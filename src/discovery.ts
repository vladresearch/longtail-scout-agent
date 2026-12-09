/**
 * Discovery: turn live CoinGecko data into scored long-tail candidates.
 *
 * Three sources, merged and de-duplicated by mint address:
 *   (a) trending coins   — /search/trending, enriched with /coins/markets
 *   (b) new Solana pools — /onchain/networks/solana/new_pools
 *   (c) top gainers      — /coins/top_gainers_losers
 *
 * Only new-pool candidates carry a Solana mint address, so only they are
 * tradeable. Trending/gainer entries are coin ids without a mint; they are
 * kept as watchlist candidates (tradeable: false) so the agent can still
 * score and log them.
 *
 * Initial filters (env-tunable):
 *   market cap  < MAX_MARKET_CAP_USD (default $50M)
 *   pool liquidity > MIN_LIQUIDITY_USD (default $10k) — only when known
 */

import type { CoinGeckoClient, MarketCoin, NewPool } from "./coingecko.js";
import { scoreCandidate, type RiskFlags, type ScoreBreakdown } from "./scoring.js";
import type { Config } from "./config.js";

export type CandidateSource = "trending" | "new_pool" | "gainer" | "watchlist";

export interface Candidate {
  mint: string | null;
  coinId: string | null;
  symbol: string;
  name: string;
  source: CandidateSource;
  tradeable: boolean;
  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  volume24hUsd: number | null;
  priceChange1hPct: number | null;
  priceChange24hPct: number | null;
  priceChange7dPct: number | null;
  liquidityUsd: number | null;
  poolAddress: string | null;
  poolCreatedAt: string | null;
  risk: RiskFlags;
  score: ScoreBreakdown | null;
}

export interface FilterResult {
  pass: boolean;
  reasons: string[];
}

export function applyFilters(c: Candidate, cfg: Config): FilterResult {
  const reasons: string[] = [];
  if (
    c.marketCapUsd !== null &&
    c.marketCapUsd !== undefined &&
    c.marketCapUsd >= cfg.maxMarketCapUsd
  ) {
    reasons.push(
      `market cap $${Math.round(c.marketCapUsd).toLocaleString()} >= limit $${cfg.maxMarketCapUsd.toLocaleString()}`,
    );
  }
  if (
    c.liquidityUsd !== null &&
    c.liquidityUsd !== undefined &&
    c.liquidityUsd < cfg.minLiquidityUsd
  ) {
    reasons.push(
      `liquidity $${Math.round(c.liquidityUsd).toLocaleString()} < minimum $${cfg.minLiquidityUsd.toLocaleString()}`,
    );
  }
  return { pass: reasons.length === 0, reasons };
}

function fromMarketCoin(
  m: MarketCoin,
  source: CandidateSource,
): Candidate {
  return {
    mint: null,
    coinId: m.id,
    symbol: (m.symbol ?? "").toUpperCase(),
    name: m.name ?? m.id,
    source,
    tradeable: false,
    priceUsd: m.current_price,
    marketCapUsd: m.market_cap,
    fdvUsd: null,
    volume24hUsd: m.total_volume,
    priceChange1hPct: m.price_change_percentage_1h_in_currency,
    priceChange24hPct: m.price_change_percentage_24h_in_currency,
    priceChange7dPct: m.price_change_percentage_7d_in_currency,
    liquidityUsd: null,
    poolAddress: null,
    poolCreatedAt: null,
    risk: {},
    score: null,
  };
}

function fromNewPool(p: NewPool): Candidate {
  const ageHours =
    p.poolCreatedAt === null
      ? null
      : (Date.now() - new Date(p.poolCreatedAt).getTime()) / 3_600_000;
  return {
    mint: p.baseTokenAddress,
    coinId: null,
    symbol: p.baseTokenSymbol.toUpperCase(),
    name: p.baseTokenName,
    source: "new_pool",
    tradeable: true,
    priceUsd: p.priceUsd,
    marketCapUsd: p.marketCapUsd,
    fdvUsd: p.fdvUsd,
    volume24hUsd: p.volumeH24Usd,
    priceChange1hPct: p.priceChangeH1,
    priceChange24hPct: p.priceChangeH24,
    priceChange7dPct: null,
    liquidityUsd: p.reserveUsd,
    poolAddress: p.poolAddress,
    poolCreatedAt: p.poolCreatedAt,
    risk: { poolAgeHours: ageHours },
    score: null,
  };
}

/**
 * Enrich the most liquid new-pool candidates with token safety data
 * (mint/freeze authority, GT score) from /tokens/{address}/info.
 * Enrichment is best-effort: a failed lookup leaves the candidate
 * unscored on risk flags rather than dropping it.
 */
export async function enrichWithTokenInfo(
  client: CoinGeckoClient,
  candidates: Candidate[],
  limit = 8,
): Promise<void> {
  const tradeable = candidates
    .filter((c) => c.tradeable && c.mint)
    .sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0))
    .slice(0, limit);
  for (const c of tradeable) {
    try {
      const info = await client.getTokenInfo(c.mint as string);
      c.risk = {
        ...c.risk,
        mintAuthorityActive: info.mintAuthority !== null,
        freezeAuthorityActive: info.freezeAuthority !== null,
        gtScore: info.gtScore,
      };
    } catch (err) {
      console.warn(
        `[discovery] token info failed for ${c.symbol} (${(err as Error).message}); continuing without safety flags.`,
      );
    }
  }
}

export async function discover(
  client: CoinGeckoClient,
  cfg: Config,
): Promise<Candidate[]> {
  const byKey = new Map<string, Candidate>();

  // (d) Explicit watchlist mints (WATCH_MINTS): screened with live token
  // data. This is the path that works on the keyless demo API, where
  // new_pools requires a key — and it lets a judge screen a token they
  // care about without waiting for it to appear in new pools.
  const watchMints = (process.env.WATCH_MINTS ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  for (const mint of watchMints) {
    try {
      const [market, info] = await Promise.all([
        client.getTokenMarket(mint),
        client.getTokenInfo(mint).catch(() => null),
      ]);
      byKey.set(`mint:${mint}`, {
        mint,
        coinId: null,
        symbol: (info?.symbol ?? "UNKNOWN").toUpperCase(),
        name: info?.name ?? mint,
        source: "watchlist",
        tradeable: true,
        priceUsd: market.priceUsd,
        marketCapUsd: market.marketCapUsd,
        fdvUsd: market.fdvUsd,
        volume24hUsd: market.volumeH24Usd,
        priceChange1hPct: market.priceChangeH1,
        priceChange24hPct: market.priceChangeH24,
        priceChange7dPct: null,
        liquidityUsd: market.liquidityUsd,
        poolAddress: null,
        poolCreatedAt: null,
        risk: {
          poolAgeHours: null,
          mintAuthorityActive:
            info === null ? undefined : info.mintAuthority !== null,
          freezeAuthorityActive:
            info === null ? undefined : info.freezeAuthority !== null,
          gtScore: info?.gtScore ?? null,
        },
        score: null,
      });
    } catch (err) {
      console.warn(
        `[discovery] watchlist mint ${mint} failed (${(err as Error).message}); skipping.`,
      );
    }
  }

  // (b) New Solana pools first: these are the tradeable candidates.
  try {
    const pools = await client.getNewPools(1);
    for (const p of pools) {
      const c = fromNewPool(p);
      byKey.set(`mint:${c.mint}`, c);
    }
  } catch (err) {
    console.warn(
      `[discovery] new pools failed (${(err as Error).message}); continuing with other sources.`,
    );
  }

  // (a) Trending coins, enriched with market data.
  try {
    const trending = await client.getTrending();
    const ids = trending.map((t) => t.id).filter(Boolean);
    const markets = await client.getMarkets(ids);
    const marketById = new Map(markets.map((m) => [m.id, m]));
    for (const t of trending) {
      const m = marketById.get(t.id);
      if (!m) continue;
      const c = fromMarketCoin(m, "trending");
      if (!byKey.has(`coin:${c.coinId}`)) byKey.set(`coin:${c.coinId}`, c);
    }
  } catch (err) {
    console.warn(
      `[discovery] trending failed (${(err as Error).message}); continuing.`,
    );
  }

  // (c) Top gainers.
  try {
    const gainers = await client.getTopGainers();
    for (const g of gainers) {
      const c = fromMarketCoin(g, "gainer");
      if (c.coinId && !byKey.has(`coin:${c.coinId}`)) {
        byKey.set(`coin:${c.coinId}`, c);
      }
    }
  } catch (err) {
    console.warn(
      `[discovery] gainers failed (${(err as Error).message}); continuing.`,
    );
  }

  const candidates = [...byKey.values()];
  await enrichWithTokenInfo(client, candidates);

  // Score everything; drop nothing here — filtering happens in the agent
  // so the decision log can record WHY each candidate was skipped.
  for (const c of candidates) {
    c.score = scoreCandidate({
      priceChange1hPct: c.priceChange1hPct,
      priceChange24hPct: c.priceChange24hPct,
      priceChange7dPct: c.priceChange7dPct,
      liquidityUsd: c.liquidityUsd,
      volume24hUsd: c.volume24hUsd,
      risk: c.risk,
    });
  }
  candidates.sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));
  return candidates;
}
