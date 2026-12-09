/**
 * Local dashboard: a zero-dependency Node http server that serves the
 * static dashboard page plus a JSON API over the agent's real state
 * (last scan, positions, decision log tail).
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { readDecisions, loadPositions, loadLastScan } from "./logger.js";

const ROOT = process.cwd();

async function sendJson(res: ServerResponse, payload: unknown): Promise<void> {
  const body = JSON.stringify(payload);
  res.writeHead(200, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(body);
}

export async function startDashboard(cfg: Config): Promise<void> {
  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/api/state") {
          const [decisions, positions, lastScan] = await Promise.all([
            readDecisions(cfg.dataDir, 50),
            loadPositions(cfg.dataDir),
            loadLastScan<Record<string, unknown>>(cfg.dataDir),
          ]);
          await sendJson(res, {
            generatedAt: new Date().toISOString(),
            network: cfg.solanaNetwork,
            decisions: decisions.slice(-20).reverse(),
            positions: positions.positions,
            dayStartPortfolioUsd: positions.dayStartPortfolioUsd,
            lastScan,
            limits: {
              maxTradePct: cfg.maxTradePct,
              maxExposurePct: cfg.maxExposurePct,
              stopLossPct: cfg.stopLossPct,
              dailyLossLimitPct: cfg.dailyLossLimitPct,
              scoreBuyThreshold: cfg.scoreBuyThreshold,
              maxMarketCapUsd: cfg.maxMarketCapUsd,
              minLiquidityUsd: cfg.minLiquidityUsd,
            },
          });
          return;
        }
        if (url.pathname === "/" || url.pathname === "/index.html") {
          const html = await fs.readFile(
            path.join(ROOT, "public", "index.html"),
            "utf8",
          );
          res.writeHead(200, { "content-type": "text/html" });
          res.end(html);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`dashboard error: ${(err as Error).message}`);
      }
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(cfg.dashboardPort, () => {
      console.log(
        `[dashboard] Longtail Scout dashboard at http://localhost:${cfg.dashboardPort}`,
      );
      console.log("[dashboard] Press Ctrl+C to stop.");
      resolve();
    });
  });
}
