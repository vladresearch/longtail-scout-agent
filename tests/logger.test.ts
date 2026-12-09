import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendDecision,
  readDecisions,
  loadPositions,
  savePositions,
  openExposureUsd,
  type DecisionEntry,
} from "../src/logger.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(path.join(tmpdir(), "scout-log-"));
  // dataDir is "<base>/data" so the log lands in "<base>/logs" (isolated).
  const dir = path.join(base, "data");
  try {
    return await fn(dir);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const entry = (over: Partial<DecisionEntry> = {}): DecisionEntry => ({
  timestamp: "2026-12-09T16:00:00.000Z",
  cycle: 1,
  mint: "So11111111111111111111111111111111111111112",
  symbol: "TEST",
  source: "new_pool",
  score: 72.5,
  momentum: 80,
  liquidity: 70,
  risk: 65,
  riskReasons: ["mint authority still active (-25)"],
  decision: "BUY",
  reason: "Score 72.5 >= threshold 65",
  amountUsd: 20,
  entryPriceUsd: 0.001,
  txSignature: "abc123",
  result: "ok",
  ...over,
});

describe("decision log format", () => {
  it("appends JSONL lines that read back verbatim", async () => {
    await withTempDir(async (dir) => {
      await appendDecision(dir, entry());
      await appendDecision(dir, entry({ symbol: "TWO", decision: "SKIP" }));
      const rows = await readDecisions(dir);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].symbol, "TEST");
      assert.equal(rows[0].decision, "BUY");
      assert.equal(rows[0].score, 72.5);
      assert.deepEqual(rows[0].riskReasons, ["mint authority still active (-25)"]);
      assert.equal(rows[1].decision, "SKIP");
    });
  });

  it("reads empty when no log exists yet", async () => {
    await withTempDir(async (dir) => {
      assert.deepEqual(await readDecisions(dir), []);
    });
  });

  it("positions round-trip and exposure sums open positions only", async () => {
    await withTempDir(async (dir) => {
      const state = {
        date: "2026-12-09",
        dayStartPortfolioUsd: 1000,
        positions: [
          {
            mint: "A", symbol: "A", entryPriceUsd: 1, amountTokens: 10,
            amountUsd: 10, entryTx: null, openedAt: "2026-12-09T00:00:00.000Z",
            status: "open" as const, closePriceUsd: null, closeTx: null,
            closeReason: null, closedAt: null,
          },
          {
            mint: "B", symbol: "B", entryPriceUsd: 2, amountTokens: 5,
            amountUsd: 10, entryTx: null, openedAt: "2026-12-09T00:00:00.000Z",
            status: "closed" as const, closePriceUsd: 1.5, closeTx: "x",
            closeReason: "stop-loss", closedAt: "2026-12-09T01:00:00.000Z",
          },
        ],
      };
      await savePositions(dir, state);
      const loaded = await loadPositions(dir);
      assert.equal(loaded.positions.length, 2);
      assert.equal(openExposureUsd(loaded), 10);
    });
  });
});
