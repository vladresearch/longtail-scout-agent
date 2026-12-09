import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  loadConfig,
  isLiveTradingEnabled,
  requireLiveTrading,
} from "../src/config.js";

describe("mainnet gating", () => {
  it("devnet by default: live trading off", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.solanaNetwork, "devnet");
    assert.equal(isLiveTradingEnabled(cfg), false);
  });

  it("mainnet without confirmation: refused", () => {
    const cfg = loadConfig({ SOLANA_NETWORK: "mainnet-beta" });
    assert.equal(isLiveTradingEnabled(cfg), false);
    assert.throws(() => requireLiveTrading(cfg), /LIVE_TRADING_CONFIRM/);
  });

  it("confirmation without mainnet: refused", () => {
    const cfg = loadConfig({
      SOLANA_NETWORK: "devnet",
      LIVE_TRADING_CONFIRM: "I_UNDERSTAND_REAL_FUNDS",
    });
    assert.equal(isLiveTradingEnabled(cfg), false);
    assert.throws(() => requireLiveTrading(cfg), /not mainnet-beta/);
  });

  it("wrong confirmation value: refused", () => {
    const cfg = loadConfig({
      SOLANA_NETWORK: "mainnet-beta",
      LIVE_TRADING_CONFIRM: "yes",
    });
    assert.equal(isLiveTradingEnabled(cfg), false);
    assert.throws(() => requireLiveTrading(cfg), /LIVE_TRADING_CONFIRM/);
  });

  it("both conditions together: allowed", () => {
    const cfg = loadConfig({
      SOLANA_NETWORK: "mainnet-beta",
      LIVE_TRADING_CONFIRM: "I_UNDERSTAND_REAL_FUNDS",
    });
    assert.equal(isLiveTradingEnabled(cfg), true);
    requireLiveTrading(cfg); // must not throw
  });

  it("rejects an invalid network name", () => {
    assert.throws(() => loadConfig({ SOLANA_NETWORK: "mainnet" }), /Invalid SOLANA_NETWORK/);
  });

  it("rejects a non-numeric threshold", () => {
    assert.throws(
      () => loadConfig({ SCORE_BUY_THRESHOLD: "high" }),
      /Invalid number/,
    );
  });
});
