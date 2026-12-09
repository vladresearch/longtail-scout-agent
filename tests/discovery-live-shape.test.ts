import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CoinGeckoClient } from "../src/coingecko.js";
import { discover } from "../src/discovery.js";
import { loadConfig } from "../src/config.js";

/**
 * Parsing test against a REAL CoinGecko pro-api response captured live
 * 2026-12-09 ~23:07 WIB via the approved connector helper (the API key
 * was never shown or stored). The fixture proves the parser handles the
 * real shape: pool ids and token ids carry a "solana_" prefix, the raw
 * mint lives in included[].attributes.address, and the symbol lives in
 * included[].attributes.symbol.
 */
const fixturePath = path.resolve(
  "tests",
  "fixtures",
  "new-pools-probe.json",
);

function stubFetch(fixture: unknown): typeof fetch {
  return (async (url: unknown) => {
    const u = String(url);
    const json = async () => {
      if (u.includes("/new_pools")) return fixture;
      if (u.includes("/search/trending")) return { coins: [] };
      if (u.includes("/top_gainers_losers")) {
        throw Object.assign(new Error("HTTP 401"), { status: 401 });
      }
      throw new Error(`unexpected URL in stub: ${u}`);
    };
    if (u.includes("/top_gainers_losers")) {
      return { ok: false, status: 401, json } as unknown as Response;
    }
    if (u.includes("/tokens/") && u.includes("/info")) {
      return { ok: false, status: 401, json } as unknown as Response;
    }
    return { ok: true, status: 200, json } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("live new-pools shape (captured pro-api fixture)", () => {
  it("parses raw mints, symbols and liquidity from the real response", async () => {
    const fixture = JSON.parse(
      await readFile(fixturePath, "utf8"),
    ) as unknown;
    const client = new CoinGeckoClient({
      baseUrl: "https://pro-api.coingecko.com/api/v3",
      apiKey: undefined,
      fetchImpl: stubFetch(fixture),
    });
    const pools = await client.getNewPools(1);
    assert.equal(pools.length, 3);
    for (const p of pools) {
      assert.match(p.baseTokenAddress, /^[A-Za-z0-9]{32,44}$/);
      assert.ok(!p.baseTokenAddress.includes("solana_"));
      assert.ok(p.baseTokenSymbol.length > 0);
      assert.ok((p.reserveUsd ?? 0) > 0);
    }
    const leanlab = pools.find((p) => p.baseTokenSymbol === "LEANLAB");
    assert.ok(leanlab, "LEANLAB pool present in fixture");
    assert.equal(
      leanlab.baseTokenAddress,
      "AURoxsGmH3uSZ6gw5xiNyTkhhAxMNgHvMsvGfZfocKL",
    );
    assert.ok((leanlab.reserveUsd ?? 0) > 500_000);
  });

  it("discovery scores the fixture pools and marks them tradeable", async () => {
    const fixture = JSON.parse(
      await readFile(fixturePath, "utf8"),
    ) as unknown;
    const client = new CoinGeckoClient({
      baseUrl: "https://pro-api.coingecko.com/api/v3",
      apiKey: undefined,
      fetchImpl: stubFetch(fixture),
    });
    const cfg = loadConfig({});
    const candidates = await discover(client, cfg);
    assert.equal(candidates.length, 3);
    for (const c of candidates) {
      assert.equal(c.tradeable, true);
      assert.ok(c.score !== null);
      assert.ok((c.score?.total ?? -1) >= 0 && (c.score?.total ?? 101) <= 100);
    }
    // Sorted by score descending (not by liquidity).
    for (let i = 1; i < candidates.length; i++) {
      assert.ok(
        (candidates[i - 1].score?.total ?? 0) >= (candidates[i].score?.total ?? 0),
      );
    }
    const leanlab = candidates.find((c) => c.symbol === "LEANLAB");
    assert.ok(leanlab, "LEANLAB candidate present");
    assert.equal(
      leanlab.mint,
      "AURoxsGmH3uSZ6gw5xiNyTkhhAxMNgHvMsvGfZfocKL",
    );
    assert.ok((leanlab.liquidityUsd ?? 0) > 500_000);
  });
});
