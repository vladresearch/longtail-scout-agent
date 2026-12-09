/**
 * CLI: longtail-scout
 *
 *   npm run scan      discovery + scoring only, no trades
 *   npm run trade     one full cycle on devnet (trade --once)
 *   npm run daemon    loop a cycle every CYCLE_MINUTES
 *   npm run report    summary of the decision log + positions
 *   npm run dashboard local dashboard on DASHBOARD_PORT
 *
 * Environment is loaded from .env when present (no dependency: a tiny
 * parser below). The CoinGecko key is never printed.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { Connection } from "@solana/web3.js";
import { loadConfig, isLiveTradingEnabled } from "./config.js";
import { runCycle } from "./agent.js";
import { readDecisions, loadPositions, openExposureUsd } from "./logger.js";
import { startDashboard } from "./dashboard.js";
import { loadOrCreateKeypair, requestDevnetAirdrop, getSolBalance } from "./wallet.js";

const ROOT = process.cwd();

async function loadDotEnv(): Promise<void> {
  try {
    const raw = await fs.readFile(path.join(ROOT, ".env"), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // No .env file: environment variables (or defaults) are used as-is.
  }
}

function printCycleSummary(
  result: Awaited<ReturnType<typeof runCycle>>,
): void {
  console.log("");
  console.log(`Cycle ${result.cycle} @ ${result.timestamp} (${result.network})`);
  console.log(
    `Portfolio: $${result.portfolioUsd.toFixed(2)} ` +
      `(${result.solBalance.toFixed(4)} SOL` +
      (result.solPriceUsd ? ` @ $${result.solPriceUsd.toFixed(2)}` : "") +
      `) — ${result.openPositions.length} open position(s)`,
  );
  if (result.halted) {
    console.log(`HALTED: ${result.haltReason}`);
    return;
  }
  console.log("");
  console.log("Top candidates (score = our formula, not a CoinGecko field):");
  for (const c of result.candidates.slice(0, 10)) {
    const s = c.score;
    console.log(
      `  ${c.symbol.padEnd(10)} ${c.source.padEnd(9)} ` +
        `score ${String(s?.total ?? "?").padStart(5)} ` +
        `(mom ${String(s?.momentum ?? "?").padStart(5)} / liq ${String(s?.liquidity ?? "?").padStart(5)} / risk ${String(s?.risk ?? "?").padStart(5)}) ` +
        `price ${c.priceUsd !== null ? "$" + c.priceUsd.toPrecision(4) : "n/a"} ` +
        `mcap ${c.marketCapUsd !== null ? "$" + Math.round(c.marketCapUsd).toLocaleString() : "n/a"} ` +
        `liq ${c.liquidityUsd !== null ? "$" + Math.round(c.liquidityUsd).toLocaleString() : "n/a"} ` +
        `${c.tradeable ? "" : "[watchlist]"}`,
    );
  }
  console.log("");
  console.log("Decisions this cycle:");
  for (const d of result.decisions) {
    console.log(
      `  ${d.decision.padEnd(13)} ${d.symbol.padEnd(10)} ` +
        `score ${String(d.score ?? "-").padStart(5)} — ${d.reason}` +
        (d.txSignature ? ` tx=${d.txSignature}` : ""),
    );
  }
}

async function cmdScan(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  const result = await runCycle(cfg, 0, { trade: false });
  printCycleSummary(result);
}

async function cmdTrade(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  if (cfg.solanaNetwork === "mainnet-beta" && !isLiveTradingEnabled(cfg)) {
    console.error(
      "ERROR: mainnet trading refused. SOLANA_NETWORK=mainnet-beta requires " +
        "LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS as well. Refusing to " +
        "move real funds.",
    );
    process.exit(2);
  }
  const result = await runCycle(cfg, 1, { trade: true });
  printCycleSummary(result);
}

async function cmdDaemon(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  if (cfg.solanaNetwork === "mainnet-beta" && !isLiveTradingEnabled(cfg)) {
    console.error(
      "ERROR: mainnet trading refused. SOLANA_NETWORK=mainnet-beta requires " +
        "LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS as well. Refusing to " +
        "move real funds.",
    );
    process.exit(2);
  }
  let cycle = 0;
  console.log(
    `[daemon] Longtail Scout running every ${cfg.cycleMinutes} min on ${cfg.solanaNetwork}. Ctrl+C to stop.`,
  );
  for (;;) {
    cycle += 1;
    try {
      const result = await runCycle(cfg, cycle, { trade: true });
      printCycleSummary(result);
    } catch (err) {
      console.error(`[daemon] cycle ${cycle} failed: ${(err as Error).message}`);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, cfg.cycleMinutes * 60_000),
    );
  }
}

async function cmdReport(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  const decisions = await readDecisions(cfg.dataDir, 500);
  const state = await loadPositions(cfg.dataDir);
  const counts: Record<string, number> = {};
  let totalBuys = 0;
  let totalBuyUsd = 0;
  for (const d of decisions) {
    counts[d.decision] = (counts[d.decision] ?? 0) + 1;
    if (d.decision === "BUY") {
      totalBuys += 1;
      totalBuyUsd += d.amountUsd ?? 0;
    }
  }
  console.log("Longtail Scout — decision log report");
  console.log(`Network: ${cfg.solanaNetwork} (live trading: ${isLiveTradingEnabled(cfg) ? "ENABLED" : "off"})`);
  console.log(`Decisions logged: ${decisions.length}`);
  for (const [kind, n] of Object.entries(counts)) {
    console.log(`  ${kind}: ${n}`);
  }
  console.log(`Buys: ${totalBuys} for $${totalBuyUsd.toFixed(2)} total`);
  console.log(`Open positions: ${state.positions.filter((p) => p.status === "open").length} ($${openExposureUsd(state).toFixed(2)} exposure)`);
  console.log(`Closed positions: ${state.positions.filter((p) => p.status === "closed").length}`);
  console.log("");
  console.log("Latest decisions:");
  for (const d of decisions.slice(-15)) {
    console.log(
      `  ${d.timestamp} ${d.decision.padEnd(13)} ${d.symbol.padEnd(10)} ` +
        `score ${String(d.score ?? "-").padStart(5)} — ${d.reason}` +
        (d.txSignature ? ` tx=${d.txSignature}` : ""),
    );
  }
}

async function cmdFaucet(cfg: ReturnType<typeof loadConfig>): Promise<void> {
  if (cfg.solanaNetwork !== "devnet") {
    console.error("ERROR: faucet only works on devnet (test SOL, no real funds).");
    process.exit(2);
  }
  const connection = new Connection(cfg.solanaRpcUrl, "confirmed");
  const wallet = await loadOrCreateKeypair(cfg.walletKeypairPath);
  const before = await getSolBalance(connection, wallet.publicKey);
  console.log(`[faucet] balance before: ${before} SOL`);
  const sig = await requestDevnetAirdrop(connection, wallet.publicKey, 2);
  const after = await getSolBalance(connection, wallet.publicKey);
  console.log(`[faucet] airdrop signature: ${sig}`);
  console.log(`[faucet] balance after: ${after} SOL`);
  console.log(`[faucet] explorer: https://explorer.solana.com/tx/${sig}?cluster=devnet`);
}

function usage(): void {
  console.log(
    [
      "Usage: longtail-scout <command>",
      "",
      "  scan       discovery + scoring only (no trades)",
      "  trade      one full cycle (use: trade --once)",
      "  faucet     request free devnet SOL for the wallet (devnet only)",
      "  daemon     loop a cycle every CYCLE_MINUTES",
      "  report     summary of the decision log + positions",
      "  dashboard  local dashboard on DASHBOARD_PORT",
      "",
      "Default network is devnet. Mainnet trading requires BOTH",
      "SOLANA_NETWORK=mainnet-beta AND LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS.",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  await loadDotEnv();
  const cfg = loadConfig(process.env);
  const [cmd, flag] = process.argv.slice(2);
  switch (cmd) {
    case "scan":
      await cmdScan(cfg);
      break;
    case "trade":
      if (flag !== "--once") {
        console.error("ERROR: trade requires --once (one cycle).");
        usage();
        process.exit(2);
      }
      await cmdTrade(cfg);
      break;
    case "faucet":
      await cmdFaucet(cfg);
      break;
    case "daemon":
      await cmdDaemon(cfg);
      break;
    case "report":
      await cmdReport(cfg);
      break;
    case "dashboard":
      await startDashboard(cfg);
      break;
    default:
      usage();
      process.exit(cmd ? 2 : 0);
  }
}

main().catch((err: unknown) => {
  console.error(`ERROR: ${(err as Error).message}`);
  process.exit(1);
});
