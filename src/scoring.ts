/**
 * Scoring (0-100, fully transparent).
 *
 * IMPORTANT: these scores are computed by Longtail Scout from CoinGecko
 * data. They are NOT CoinGecko fields. CoinGecko supplies the raw numbers
 * (prices, volumes, liquidity, authorities, holder counts); the formula
 * below turns them into one number.
 *
 *   total = 0.40 * momentum + 0.30 * liquidity + 0.30 * risk
 *
 * Momentum (0-100): rewards recent price strength.
 *   momentum = clamp(50 + 2*chg24h% + 3*chg1h% + 0.3*chg7d%, 0, 100)
 *   Missing changes count as 0.
 *
 * Liquidity (0-100): rewards deep pools, punishes thin or churned pools.
 *   base = clamp(20 * log10(max(liquidityUsd, 1)), 0, 100)
 *   volume/liquidity ratio r = volume24h / liquidity:
 *     r > 2   -> +5  (heavy turnover vs depth)
 *     r < 0.05 -> -10 (stale pool)
 *   Missing liquidity scores 0.
 *
 * Risk (0-100, higher = safer): starts at 100, subtracts penalties.
 *   mint authority still active   -25
 *   freeze authority still active -20
 *   top-10 holders > 50%          -15  (or > 30%: -8)
 *   pool younger than 24h          -10
 *   CoinGecko GT score < 50        -10  (only when a GT score is present)
 *   Unknown fields are NOT penalised: absence of data is not evidence
 *   of risk, it just means the other components carry the score.
 */

export interface RiskFlags {
  mintAuthorityActive?: boolean;
  freezeAuthorityActive?: boolean;
  top10HolderSharePct?: number | null;
  poolAgeHours?: number | null;
  gtScore?: number | null;
}

export interface Scorable {
  priceChange1hPct?: number | null;
  priceChange24hPct?: number | null;
  priceChange7dPct?: number | null;
  liquidityUsd?: number | null;
  volume24hUsd?: number | null;
  risk?: RiskFlags;
}

export interface ScoreBreakdown {
  momentum: number;
  liquidity: number;
  risk: number;
  total: number;
  reasons: string[];
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

export function scoreMomentum(c: Scorable): number {
  const h1 = c.priceChange1hPct ?? 0;
  const h24 = c.priceChange24hPct ?? 0;
  const d7 = c.priceChange7dPct ?? 0;
  return clamp(50 + 2 * h24 + 3 * h1 + 0.3 * d7, 0, 100);
}

export function scoreLiquidity(c: Scorable): number {
  if (c.liquidityUsd === null || c.liquidityUsd === undefined) return 0;
  let score = clamp(20 * Math.log10(Math.max(c.liquidityUsd, 1)), 0, 100);
  if (c.volume24hUsd !== null && c.volume24hUsd !== undefined) {
    const ratio = c.volume24hUsd / Math.max(c.liquidityUsd, 1);
    if (ratio > 2) score += 5;
    else if (ratio < 0.05) score -= 10;
  }
  return clamp(score, 0, 100);
}

export function scoreRisk(c: Scorable): { score: number; reasons: string[] } {
  let score = 100;
  const reasons: string[] = [];
  const r = c.risk ?? {};
  if (r.mintAuthorityActive) {
    score -= 25;
    reasons.push("mint authority still active (-25)");
  }
  if (r.freezeAuthorityActive) {
    score -= 20;
    reasons.push("freeze authority still active (-20)");
  }
  if (r.top10HolderSharePct !== null && r.top10HolderSharePct !== undefined) {
    if (r.top10HolderSharePct > 50) {
      score -= 15;
      reasons.push(
        `top-10 holders own ${r.top10HolderSharePct.toFixed(1)}% (-15)`,
      );
    } else if (r.top10HolderSharePct > 30) {
      score -= 8;
      reasons.push(
        `top-10 holders own ${r.top10HolderSharePct.toFixed(1)}% (-8)`,
      );
    }
  }
  if (r.poolAgeHours !== null && r.poolAgeHours !== undefined) {
    if (r.poolAgeHours < 24) {
      score -= 10;
      reasons.push(`pool is ${r.poolAgeHours.toFixed(1)}h old (-10)`);
    }
  }
  if (r.gtScore !== null && r.gtScore !== undefined && r.gtScore < 50) {
    score -= 10;
    reasons.push(`CoinGecko GT score ${r.gtScore} < 50 (-10)`);
  }
  return { score: clamp(score, 0, 100), reasons };
}

export function scoreCandidate(c: Scorable): ScoreBreakdown {
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const momentum = round1(scoreMomentum(c));
  const liquidity = round1(scoreLiquidity(c));
  const { score: risk, reasons } = scoreRisk(c);
  const total = round1(0.4 * momentum + 0.3 * liquidity + 0.3 * risk);
  return { momentum, liquidity, risk: round1(risk), total, reasons };
}
