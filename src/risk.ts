/**
 * Risk limits. All thresholds come from the environment (see .env.example)
 * and are fractions of portfolio value unless stated otherwise.
 *
 *   MAX_TRADE_PCT        max 2% of portfolio per trade (default)
 *   MAX_EXPOSURE_PCT     max 10% of portfolio in open positions (default)
 *   STOP_LOSS_PCT        sell when price falls 8% below entry (default)
 *   DAILY_LOSS_LIMIT_PCT halt everything when the day's loss exceeds 5%
 */

export interface RiskConfig {
  maxTradePct: number;
  maxExposurePct: number;
  stopLossPct: number;
  dailyLossLimitPct: number;
}

/** Maximum USD size of a single new trade. */
export function tradeSizeUsd(portfolioUsd: number, cfg: RiskConfig): number {
  if (portfolioUsd <= 0) return 0;
  return portfolioUsd * cfg.maxTradePct;
}

/** True when adding `newTradeUsd` keeps total exposure within the cap. */
export function exposureAllows(
  currentExposureUsd: number,
  newTradeUsd: number,
  portfolioUsd: number,
  cfg: RiskConfig,
): boolean {
  if (portfolioUsd <= 0) return false;
  return (
    currentExposureUsd + newTradeUsd <= portfolioUsd * cfg.maxExposurePct
  );
}

/** True when the current price is at or below the stop-loss line. */
export function stopLossTriggered(
  entryPriceUsd: number,
  currentPriceUsd: number,
  cfg: RiskConfig,
): boolean {
  if (entryPriceUsd <= 0 || currentPriceUsd <= 0) return false;
  return currentPriceUsd <= entryPriceUsd * (1 - cfg.stopLossPct);
}

/** True when the portfolio has lost more than the daily limit vs day start. */
export function dailyLossExceeded(
  dayStartUsd: number,
  currentUsd: number,
  cfg: RiskConfig,
): boolean {
  if (dayStartUsd <= 0) return false;
  return currentUsd < dayStartUsd * (1 - cfg.dailyLossLimitPct);
}

/** Percentage change from entry to current price. */
export function pnlPct(
  entryPriceUsd: number,
  currentPriceUsd: number,
): number {
  if (entryPriceUsd <= 0) return 0;
  return ((currentPriceUsd - entryPriceUsd) / entryPriceUsd) * 100;
}
