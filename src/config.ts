/**
 * Configuration: every tunable value comes from the environment, with safe
 * defaults. Nothing here holds a secret; the CoinGecko key is read at
 * runtime and never logged (see coingecko.ts).
 */

import { PublicKey } from "@solana/web3.js";

export type SolanaNetwork = "devnet" | "mainnet-beta";

export interface Config {
  coingeckoApiKey: string | undefined;
  coingeckoBaseUrl: string;
  solanaNetwork: SolanaNetwork;
  solanaRpcUrl: string;
  walletKeypairPath: string;
  liveTradingConfirm: string | undefined;
  maxMarketCapUsd: number;
  minLiquidityUsd: number;
  scoreBuyThreshold: number;
  maxTradePct: number;
  maxExposurePct: number;
  stopLossPct: number;
  dailyLossLimitPct: number;
  cycleMinutes: number;
  dashboardPort: number;
  jupiterBaseUrl: string;
  jupiterSlippageBps: number;
  /** Maximum Jupiter price impact (%) a mainnet swap may accept. */
  maxPriceImpactPct: number;
  /** Explicit watchlist mints, validated as Solana addresses. */
  watchMints: string[];
  dataDir: string;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid number for ${key}: ${raw}`);
  }
  return parsed;
}

function checkRange(
  key: string,
  value: number,
  lo: number,
  hi: number,
  loInclusive: boolean,
  hiInclusive: boolean,
): void {
  const loOk = loInclusive ? value >= lo : value > lo;
  const hiOk = hiInclusive ? value <= hi : value < hi;
  if (!loOk || !hiOk) {
    throw new Error(
      `Invalid ${key}: ${value} (expected ` +
        `${loInclusive ? "[" : "("}${lo}, ${hi}${hiInclusive ? "]" : ")"})`,
    );
  }
}

function isValidMint(mint: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return false;
  try {
    new PublicKey(mint);
    return true;
  } catch {
    return false;
  }
}

export function parseWatchMints(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const mints = raw.split(",").map((m) => m.trim()).filter(Boolean);
  for (const m of mints) {
    if (!isValidMint(m)) {
      throw new Error(
        `Invalid WATCH_MINTS entry: ${m} (expected a base58 Solana mint address)`,
      );
    }
  }
  return mints;
}

/**
 * The RPC endpoint must belong to the configured network. A free-form
 * SOLANA_RPC_URL pointing at mainnet while SOLANA_NETWORK=devnet (or the
 * reverse) would let real funds move under a devnet label, so a mismatch
 * is a hard startup error, not a warning.
 */
export function validateRpcMatchesNetwork(
  network: SolanaNetwork,
  rpcUrl: string,
): void {
  let host: string;
  try {
    host = new URL(rpcUrl).hostname.toLowerCase();
  } catch {
    throw new Error(`Invalid SOLANA_RPC_URL: ${rpcUrl} (not a valid URL)`);
  }
  if (!host) throw new Error(`Invalid SOLANA_RPC_URL: ${rpcUrl} (no hostname)`);
  if (network === "devnet" && host.includes("mainnet")) {
    throw new Error(
      `SOLANA_RPC_URL host ${host} looks like mainnet but ` +
        `SOLANA_NETWORK=devnet; refusing to run with a mainnet RPC on devnet.`,
    );
  }
  if (network === "mainnet-beta" && host.includes("devnet")) {
    throw new Error(
      `SOLANA_RPC_URL host ${host} looks like devnet but ` +
        `SOLANA_NETWORK=mainnet-beta; refusing to run with a devnet RPC on mainnet.`,
    );
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const networkRaw = (env.SOLANA_NETWORK ?? "devnet").trim();
  if (networkRaw !== "devnet" && networkRaw !== "mainnet-beta") {
    throw new Error(
      `Invalid SOLANA_NETWORK: ${networkRaw} (expected devnet or mainnet-beta)`,
    );
  }
  const network = networkRaw as SolanaNetwork;
  const rpcUrl =
    env.SOLANA_RPC_URL ||
    (network === "mainnet-beta"
      ? "https://api.mainnet-beta.solana.com"
      : "https://api.devnet.solana.com");
  validateRpcMatchesNetwork(network, rpcUrl);

  const scoreBuyThreshold = num(env, "SCORE_BUY_THRESHOLD", 65);
  checkRange("SCORE_BUY_THRESHOLD", scoreBuyThreshold, 0, 100, true, true);
  const maxTradePct = num(env, "MAX_TRADE_PCT", 0.02);
  checkRange("MAX_TRADE_PCT", maxTradePct, 0, 1, false, true);
  const maxExposurePct = num(env, "MAX_EXPOSURE_PCT", 0.1);
  checkRange("MAX_EXPOSURE_PCT", maxExposurePct, 0, 1, false, true);
  const stopLossPct = num(env, "STOP_LOSS_PCT", 0.08);
  checkRange("STOP_LOSS_PCT", stopLossPct, 0, 1, true, false);
  const dailyLossLimitPct = num(env, "DAILY_LOSS_LIMIT_PCT", 0.05);
  checkRange("DAILY_LOSS_LIMIT_PCT", dailyLossLimitPct, 0, 1, true, false);
  const cycleMinutes = num(env, "CYCLE_MINUTES", 15);
  checkRange("CYCLE_MINUTES", cycleMinutes, 1, Number.MAX_SAFE_INTEGER, true, true);
  const jupiterSlippageBps = num(env, "JUPITER_SLIPPAGE_BPS", 50);
  checkRange("JUPITER_SLIPPAGE_BPS", jupiterSlippageBps, 0, 10000, false, true);
  const maxPriceImpactPct = num(env, "MAX_PRICE_IMPACT_PCT", 5);
  checkRange("MAX_PRICE_IMPACT_PCT", maxPriceImpactPct, 0, 100, false, true);
  const dashboardPort = num(env, "DASHBOARD_PORT", 3000);
  checkRange("DASHBOARD_PORT", dashboardPort, 1, 65535, true, true);
  const maxMarketCapUsd = num(env, "MAX_MARKET_CAP_USD", 50_000_000);
  if (!(maxMarketCapUsd > 0)) {
    throw new Error(`Invalid MAX_MARKET_CAP_USD: ${maxMarketCapUsd} (expected > 0)`);
  }
  const minLiquidityUsd = num(env, "MIN_LIQUIDITY_USD", 10_000);
  if (!(minLiquidityUsd >= 0)) {
    throw new Error(`Invalid MIN_LIQUIDITY_USD: ${minLiquidityUsd} (expected >= 0)`);
  }

  return {
    coingeckoApiKey: env.COINGECKO_API_KEY || undefined,
    coingeckoBaseUrl: (env.COINGECKO_BASE_URL ||
      "https://pro-api.coingecko.com/api/v3").replace(/\/$/, ""),
    solanaNetwork: network,
    solanaRpcUrl: rpcUrl,
    walletKeypairPath: env.WALLET_KEYPAIR_PATH || "./wallet-devnet.json",
    liveTradingConfirm: env.LIVE_TRADING_CONFIRM || undefined,
    maxMarketCapUsd,
    minLiquidityUsd,
    scoreBuyThreshold,
    maxTradePct,
    maxExposurePct,
    stopLossPct,
    dailyLossLimitPct,
    cycleMinutes,
    dashboardPort,
    jupiterBaseUrl: (env.JUPITER_BASE_URL ||
      "https://api.jup.ag/swap/v1").replace(/\/$/, ""),
    jupiterSlippageBps,
    maxPriceImpactPct,
    watchMints: parseWatchMints(env.WATCH_MINTS),
    dataDir: env.DATA_DIR || "./data",
  };
}

/**
 * MAINNET GATING: live trading with real funds is off by default and only
 * unlocks when BOTH conditions hold:
 *   1. SOLANA_NETWORK=mainnet-beta
 *   2. LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS
 * Anything else throws, and the CLI exits non-zero. There is no way to
 * enable mainnet trading with a single flag.
 */
export const LIVE_TRADING_CONFIRM_VALUE = "I_UNDERSTAND_REAL_FUNDS";

export function isLiveTradingEnabled(cfg: Config): boolean {
  return (
    cfg.solanaNetwork === "mainnet-beta" &&
    cfg.liveTradingConfirm === LIVE_TRADING_CONFIRM_VALUE
  );
}

export function requireLiveTrading(cfg: Config): void {
  if (cfg.solanaNetwork !== "mainnet-beta") {
    throw new Error(
      "Live trading refused: SOLANA_NETWORK is not mainnet-beta. " +
        "The agent runs on devnet by default and never moves real funds unless " +
        "SOLANA_NETWORK=mainnet-beta AND " +
        "LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS are both set.",
    );
  }
  if (cfg.liveTradingConfirm !== LIVE_TRADING_CONFIRM_VALUE) {
    throw new Error(
      "Live trading refused: SOLANA_NETWORK=mainnet-beta but " +
        "LIVE_TRADING_CONFIRM is not set to I_UNDERSTAND_REAL_FUNDS. " +
        "Mainnet trading requires both values; refusing to move real funds.",
    );
  }
}
