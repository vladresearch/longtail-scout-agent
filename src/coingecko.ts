/**
 * CoinGecko API client (plain REST, no SDK).
 *
 * Auth: the API key is read from COINGECKO_API_KEY at runtime and sent only
 * in the `x-cg-pro-api-key` header. It is NEVER logged, never written to a
 * file, and never appears in any error message. Set COINGECKO_BASE_URL to
 * https://api.coingecko.com/api/v3 to use the keyless demo API instead.
 *
 * Endpoints used (see README "How CoinGecko API is used"):
 * - GET /search/trending            trending coins
 * - GET /coins/top_gainers_losers  top gainers (paid plan; graceful fallback)
 * - GET /coins/markets              market cap / volume / price changes
 * - GET /onchain/networks/solana/new_pools   new Solana pools
 * - GET /onchain/networks/solana/tokens/{address}          token + top pools
 * - GET /onchain/networks/solana/tokens/{address}/info     mint/freeze authority, holders
 * - GET /onchain/simple/networks/solana/token_price/{addresses}
 * - GET /simple/price                SOL/USD for portfolio valuation
 */

export interface CoinGeckoClientOptions {
  baseUrl: string;
  apiKey: string | undefined;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
}

interface TrendingItem {
  id: string;
  symbol: string;
  name: string;
  market_cap_rank?: number | null;
}

export interface MarketCoin {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  total_volume: number | null;
  price_change_percentage_1h_in_currency: number | null;
  price_change_percentage_24h_in_currency: number | null;
  price_change_percentage_7d_in_currency: number | null;
}

export interface NewPool {
  poolAddress: string;
  poolCreatedAt: string | null;
  baseTokenAddress: string;
  baseTokenSymbol: string;
  baseTokenName: string;
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  reserveUsd: number | null;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
  volumeH24Usd: number | null;
}

export interface TokenInfo {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  holdersCount: number | null;
  gtScore: number | null;
  name: string | null;
  symbol: string | null;
  description: string | null;
}

export interface TokenMarket {
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volumeH24Usd: number | null;
  priceChangeH1: number | null;
  priceChangeH24: number | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CoinGeckoClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;

  constructor(opts: CoinGeckoClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? 1;
  }

  /** Low-level GET. Never includes the key in logs or error text. */
  async get<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const headers: Record<string, string> = { accept: "application/json" };
      if (this.apiKey) headers["x-cg-pro-api-key"] = this.apiKey;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers });
      } catch (err) {
        lastError = err;
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (res.status === 429) {
        // Rate limited: back off once, then give up loudly instead of
        // inventing data.
        lastError = new Error(`CoinGecko rate limited (429) on ${path}`);
        await sleep(60_000);
        continue;
      }
      if (!res.ok) {
        throw new Error(
          `CoinGecko request failed: ${path} -> HTTP ${res.status}`,
        );
      }
      return (await res.json()) as T;
    }
    throw new Error(
      `CoinGecko request failed after retries: ${path} (${String(lastError)})`,
    );
  }

  async getTrending(): Promise<TrendingItem[]> {
    const data = await this.get<{ coins: { item: TrendingItem }[] }>(
      "/search/trending",
    );
    return (data.coins ?? []).map((c) => c.item);
  }

  /** Top gainers/losers is a paid endpoint; returns [] when not available. */
  async getTopGainers(): Promise<MarketCoin[]> {
    try {
      const data = await this.get<{ top_gainers: MarketCoin[] }>(
        "/coins/top_gainers_losers?vs_currency=usd&duration=24h",
      );
      return data.top_gainers ?? [];
    } catch (err) {
      console.warn(
        `[coingecko] top gainers unavailable (${(err as Error).message}); continuing without it.`,
      );
      return [];
    }
  }

  async getMarkets(ids: string[]): Promise<MarketCoin[]> {
    if (ids.length === 0) return [];
    const params = new URLSearchParams({
      vs_currency: "usd",
      ids: ids.join(","),
      order: "market_cap_desc",
      per_page: String(Math.min(ids.length, 250)),
      page: "1",
      price_change_percentage: "1h,24h,7d",
    });
    return this.get<MarketCoin[]>(`/coins/markets?${params.toString()}`);
  }

  async getNewPools(page = 1): Promise<NewPool[]> {
    const data = await this.get<{
      data: Record<string, unknown>[];
      included?: { id: string; attributes: Record<string, unknown> }[];
    }>(`/onchain/networks/solana/new_pools?include=base_token&page=${page}`);
    // The `included` array carries the base tokens: id "solana_<mint>",
    // attributes.address = raw mint, plus name/symbol.
    const includedById = new Map<string, Record<string, unknown>>();
    for (const inc of data.included ?? []) {
      includedById.set(inc.id, inc.attributes ?? {});
    }
    const stripPrefix = (id: string): string =>
      id.startsWith("solana_") ? id.slice("solana_".length) : id;
    const pools: NewPool[] = [];
    for (const raw of data.data ?? []) {
      const attrs = (raw.attributes ?? {}) as Record<string, unknown>;
      const rel = (raw.relationships ?? {}) as Record<string, unknown>;
      const baseToken = (rel.base_token ?? {}) as Record<string, unknown>;
      const tokenData = (baseToken.data ?? {}) as Record<string, unknown>;
      const tokenId = String(tokenData.id ?? "");
      const included = includedById.get(tokenId) ?? {};
      const priceChange = (attrs.price_change_percentage ?? {}) as Record<
        string,
        unknown
      >;
      const volume = (attrs.volume_usd ?? {}) as Record<string, unknown>;
      const num = (v: unknown): number | null => {
        if (v === null || v === undefined) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const poolName =
        typeof attrs.name === "string" ? attrs.name : "";
      const symbolFromPool = poolName.split(" / ")[0] ?? "";
      pools.push({
        poolAddress: String(attrs.address ?? stripPrefix(String(raw.id ?? ""))),
        poolCreatedAt:
          typeof attrs.pool_created_at === "string"
            ? attrs.pool_created_at
            : null,
        baseTokenAddress: String(
          included.address ?? stripPrefix(tokenId),
        ),
        baseTokenSymbol: String(
          included.symbol ?? symbolFromPool,
        ),
        baseTokenName: String(included.name ?? poolName),
        priceUsd: num(attrs.base_token_price_usd),
        fdvUsd: num(attrs.fdv_usd),
        marketCapUsd: num(attrs.market_cap_usd),
        reserveUsd: num(attrs.reserve_in_usd),
        priceChangeH1: num(priceChange.h1),
        priceChangeH24: num(priceChange.h24),
        volumeH24Usd: num(volume.h24),
      });
    }
    return pools.filter((p) => p.baseTokenAddress && p.poolAddress);
  }

  async getTokenInfo(address: string): Promise<TokenInfo> {
    const data = await this.get<{ data: { attributes: Record<string, unknown> } }>(
      `/onchain/networks/solana/tokens/${address}/info`,
    );
    const a = data.data?.attributes ?? {};
    const num = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    return {
      mintAuthority:
        typeof a.mint_authority === "string" ? a.mint_authority : null,
      freezeAuthority:
        typeof a.freeze_authority === "string" ? a.freeze_authority : null,
      holdersCount: num(a.holders_count ?? a.holder_count),
      gtScore: num(a.gt_score),
      name: typeof a.name === "string" ? a.name : null,
      symbol: typeof a.symbol === "string" ? a.symbol : null,
      description:
        typeof a.description === "string" ? a.description : null,
    };
  }

  async getTokenMarket(address: string): Promise<TokenMarket> {
    const data = await this.get<{
      data: { attributes: Record<string, unknown> };
      included?: { attributes: Record<string, unknown> }[];
    }>(`/onchain/networks/solana/tokens/${address}?include=top_pools`);
    const a = data.data?.attributes ?? {};
    const num = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const priceChange = (a.price_change_percentage ?? {}) as Record<
      string,
      unknown
    >;
    const volume = (a.volume_usd ?? {}) as Record<string, unknown>;
    const topPool = (data.included ?? [])[0]?.attributes ?? {};
    return {
      priceUsd: num(a.price_usd),
      fdvUsd: num(a.fdv_usd),
      marketCapUsd: num(a.market_cap_usd),
      liquidityUsd: num(topPool.reserve_in_usd ?? a.reserve_in_usd),
      volumeH24Usd: num(volume.h24),
      priceChangeH1: num(priceChange.h1),
      priceChangeH24: num(priceChange.h24),
    };
  }

  /** Live USD price for one or more token addresses (onchain). */
  async getTokenPrices(
    addresses: string[],
  ): Promise<Record<string, { usd: number | null }>> {
    if (addresses.length === 0) return {};
    const data = await this.get<{
      data: {
        attributes: { token_prices: Record<string, string> };
      };
    }>(
      `/onchain/simple/networks/solana/token_price/${addresses.join(",")}`,
    );
    const out: Record<string, { usd: number | null }> = {};
    const prices = data.data?.attributes?.token_prices ?? {};
    for (const [addr, price] of Object.entries(prices)) {
      const n = Number(price);
      out[addr] = { usd: Number.isFinite(n) ? n : null };
    }
    return out;
  }

  /** Simple price for CoinGecko coin ids (used for SOL/USD valuation). */
  async getSimplePrice(ids: string[]): Promise<Record<string, number>> {
    if (ids.length === 0) return {};
    const params = new URLSearchParams({
      ids: ids.join(","),
      vs_currencies: "usd",
    });
    const data = await this.get<Record<string, { usd: number }>>(
      `/simple/price?${params.toString()}`,
    );
    const out: Record<string, number> = {};
    for (const [id, v] of Object.entries(data)) {
      if (typeof v?.usd === "number" && Number.isFinite(v.usd)) out[id] = v.usd;
    }
    return out;
  }
}
