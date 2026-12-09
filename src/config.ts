/**
 * Configuration: every tunable value comes from the environment, with safe
 * defaults. Nothing here holds a secret; the CoinGecko key is read at
 * runtime and never logged (see coingecko.ts).
 */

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const networkRaw = (env.SOLANA_NETWORK ?? "devnet").trim();
  if (networkRaw !== "devnet" && networkRaw !== "mainnet-beta") {
    throw new Error(
      `Invalid SOLANA_NETWORK: ${networkRaw} (expected devnet or mainnet-beta)`,
    );
  }
  const network = networkRaw as SolanaNetwork;
  return {
    coingeckoApiKey: env.COINGECKO_API_KEY || undefined,
    coingeckoBaseUrl: (env.COINGECKO_BASE_URL ||
      "https://pro-api.coingecko.com/api/v3").replace(/\/$/, ""),
    solanaNetwork: network,
    solanaRpcUrl:
      env.SOLANA_RPC_URL ||
      (network === "mainnet-beta"
        ? "https://api.mainnet-beta.solana.com"
        : "https://api.devnet.solana.com"),
    walletKeypairPath: env.WALLET_KEYPAIR_PATH || "./wallet-devnet.json",
    liveTradingConfirm: env.LIVE_TRADING_CONFIRM || undefined,
    maxMarketCapUsd: num(env, "MAX_MARKET_CAP_USD", 50_000_000),
    minLiquidityUsd: num(env, "MIN_LIQUIDITY_USD", 10_000),
    scoreBuyThreshold: num(env, "SCORE_BUY_THRESHOLD", 65),
    maxTradePct: num(env, "MAX_TRADE_PCT", 0.02),
    maxExposurePct: num(env, "MAX_EXPOSURE_PCT", 0.1),
    stopLossPct: num(env, "STOP_LOSS_PCT", 0.08),
    dailyLossLimitPct: num(env, "DAILY_LOSS_LIMIT_PCT", 0.05),
    cycleMinutes: num(env, "CYCLE_MINUTES", 15),
    dashboardPort: num(env, "DASHBOARD_PORT", 3000),
    jupiterBaseUrl: (env.JUPITER_BASE_URL ||
      "https://api.jup.ag/swap/v1").replace(/\/$/, ""),
    jupiterSlippageBps: num(env, "JUPITER_SLIPPAGE_BPS", 50),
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
