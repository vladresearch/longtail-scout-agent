import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyFilters, type Candidate } from "../src/discovery.js";
import { loadConfig } from "../src/config.js";

const cfg = loadConfig({});

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  mint: "Mint111111111111111111111111111111111111111",
  coinId: null,
  symbol: "TEST",
  name: "Test Token",
  source: "new_pool",
  tradeable: true,
  priceUsd: 0.001,
  marketCapUsd: 1_000_000,
  fdvUsd: 2_000_000,
  volume24hUsd: 50_000,
  priceChange1hPct: 5,
  priceChange24hPct: 12,
  priceChange7dPct: null,
  liquidityUsd: 100_000,
  poolAddress: "Pool111111111111111111111111111111111111111",
  poolCreatedAt: "2026-12-08T00:00:00.000Z",
  risk: {},
  score: null,
  ...over,
});

describe("discovery filters", () => {
  it("passes a small-cap, liquid candidate", () => {
    const r = applyFilters(candidate(), cfg);
    assert.equal(r.pass, true);
    assert.deepEqual(r.reasons, []);
  });

  it("rejects market cap at or above the $50M default", () => {
    const r = applyFilters(candidate({ marketCapUsd: 50_000_000 }), cfg);
    assert.equal(r.pass, false);
    assert.match(r.reasons[0], /market cap/);
  });

  it("rejects liquidity below the $10k default", () => {
    const r = applyFilters(candidate({ liquidityUsd: 9_999 }), cfg);
    assert.equal(r.pass, false);
    assert.match(r.reasons[0], /liquidity/);
  });

  it("does not reject when market cap or liquidity is unknown", () => {
    const r = applyFilters(
      candidate({ marketCapUsd: null, liquidityUsd: null }),
      cfg,
    );
    assert.equal(r.pass, true);
  });

  it("respects env overrides", () => {
    const strict = loadConfig({
      MAX_MARKET_CAP_USD: "100000",
      MIN_LIQUIDITY_USD: "200000",
    });
    assert.equal(applyFilters(candidate(), strict).pass, false);
  });
});
