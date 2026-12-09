import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  tradeSizeUsd,
  exposureAllows,
  stopLossTriggered,
  dailyLossExceeded,
  pnlPct,
} from "../src/risk.js";

const cfg = {
  maxTradePct: 0.02,
  maxExposurePct: 0.1,
  stopLossPct: 0.08,
  dailyLossLimitPct: 0.05,
};

describe("risk limits", () => {
  it("trade size is 2% of the portfolio", () => {
    assert.equal(tradeSizeUsd(10_000, cfg), 200);
    assert.equal(tradeSizeUsd(0, cfg), 0);
  });

  it("exposure cap blocks the 11th percent", () => {
    assert.equal(exposureAllows(900, 100, 10_000, cfg), true);
    assert.equal(exposureAllows(900, 101, 10_000, cfg), false);
    assert.equal(exposureAllows(0, 1, 0, cfg), false);
  });

  it("stop-loss triggers at exactly -8% and not at -7.9%", () => {
    assert.equal(stopLossTriggered(1.0, 0.92, cfg), true);
    assert.equal(stopLossTriggered(1.0, 0.921, cfg), false);
    assert.equal(stopLossTriggered(1.0, 1.1, cfg), false);
  });

  it("daily kill-switch triggers past -5% vs day start", () => {
    assert.equal(dailyLossExceeded(10_000, 9_499, cfg), true);
    assert.equal(dailyLossExceeded(10_000, 9_500, cfg), false);
    assert.equal(dailyLossExceeded(10_000, 10_500, cfg), false);
  });

  it("pnlPct measures entry-to-current change", () => {
    assert.ok(Math.abs(pnlPct(1.0, 1.08) - 8) < 1e-9);
    assert.equal(pnlPct(2.0, 1.0), -50);
  });
});
