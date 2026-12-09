import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  scoreMomentum,
  scoreLiquidity,
  scoreRisk,
  scoreCandidate,
} from "../src/scoring.js";

describe("scoring math", () => {
  it("momentum is 50 with no price changes", () => {
    assert.equal(scoreMomentum({}), 50);
  });

  it("momentum rewards 24h and 1h gains per the documented formula", () => {
    // 50 + 2*10 + 3*5 + 0.3*20 = 91
    assert.equal(
      scoreMomentum({
        priceChange24hPct: 10,
        priceChange1hPct: 5,
        priceChange7dPct: 20,
      }),
      91,
    );
  });

  it("momentum clamps to 0..100", () => {
    assert.equal(
      scoreMomentum({ priceChange24hPct: 500, priceChange1hPct: 500 }),
      100,
    );
    assert.equal(
      scoreMomentum({ priceChange24hPct: -500, priceChange1hPct: -500 }),
      0,
    );
  });

  it("liquidity is 0 when unknown and 100 at $100k+", () => {
    assert.equal(scoreLiquidity({}), 0);
    assert.equal(scoreLiquidity({ liquidityUsd: 100_000 }), 100);
    assert.equal(scoreLiquidity({ liquidityUsd: 10_000 }), 80);
  });

  it("liquidity penalises a stale pool (tiny volume vs depth)", () => {
    // base 80 for $10k, ratio 0.01 -> -10 = 70
    assert.equal(
      scoreLiquidity({ liquidityUsd: 10_000, volume24hUsd: 100 }),
      70,
    );
  });

  it("risk starts at 100 and subtracts the documented penalties", () => {
    const { score, reasons } = scoreRisk({
      risk: { mintAuthorityActive: true, freezeAuthorityActive: true },
    });
    assert.equal(score, 55);
    assert.equal(reasons.length, 2);
  });

  it("risk penalises holder concentration bands", () => {
    assert.equal(
      scoreRisk({ risk: { top10HolderSharePct: 60 } }).score,
      85,
    );
    assert.equal(
      scoreRisk({ risk: { top10HolderSharePct: 40 } }).score,
      92,
    );
    assert.equal(
      scoreRisk({ risk: { top10HolderSharePct: 20 } }).score,
      100,
    );
  });

  it("risk does not penalise unknown fields", () => {
    assert.equal(scoreRisk({ risk: {} }).score, 100);
  });

  it("total is the documented 40/30/30 blend", () => {
    const s = scoreCandidate({
      priceChange24hPct: 10,
      priceChange1hPct: 5,
      priceChange7dPct: 20,
      liquidityUsd: 10_000,
      volume24hUsd: 5_000,
      risk: {},
    });
    // momentum 91, liquidity 80, risk 100 -> 0.4*91+0.3*80+0.3*100 = 90.4
    assert.equal(s.momentum, 91);
    assert.equal(s.liquidity, 80);
    assert.equal(s.risk, 100);
    assert.equal(s.total, 90.4);
  });
});
