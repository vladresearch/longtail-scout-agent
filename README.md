# Longtail Scout Agent

An autonomous AI trading agent for Solana long-tail tokens, grounded in live
CoinGecko API data. It discovers new Solana pools and trending tokens, scores
each candidate with a transparent formula, and executes risk-managed trades
with strict position sizing, stop-loss, and a complete decision log.

Built for the **Superteam Long Tail hackathon** (AI Agents track, December
2026). Built entirely during the hackathon window (9 December 2026); this is
a new project, not a reskin of a template or the builder-kit recipe.

> **Repo URL:** pending — the public GitHub repo will be created by the
> project owner; this README will link it here once it exists
> (`https://github.com/<username>/<repo>`).

## What it does

1. **Discovers** long-tail Solana candidates from three live CoinGecko
   sources: trending coins, new Solana pools (onchain), and top gainers.
2. **Scores** every candidate 0–100 (momentum 40%, liquidity 30%, risk 30%)
   with the full formula below — the score is ours, not a CoinGecko field.
3. **Decides** BUY / SKIP / WATCH / SELL_STOPLOSS / HALT and appends every
   decision, with its score breakdown and reason, to an append-only JSONL
   log (`logs/decisions.jsonl`).
4. **Executes** on Solana devnet by default, with a real on-chain settlement
   transaction per trade. Mainnet is double-gated (see below).
5. **Manages risk**: max 2% of portfolio per trade, max 10% total exposure,
   −8% stop-loss checked against live CoinGecko prices, and a kill-switch
   that halts all trading if the day's loss exceeds 5%.
6. **Shows its work** on a local dashboard (`npm run dashboard`) with
   portfolio, open positions, top candidates, and the latest decisions.

## Quick start

Requires Node.js 20+ and npm. No paid services.

```bash
git clone https://github.com/<username>/<repo>
cd longtail-scout-agent
npm install
cp .env.example .env
```

### 1. CoinGecko API key

Get a key (free Analyst plan for hackathon builders — claim it via the
Superteam Earn listing before 12 Dec 2026, 23:59 UTC):

- Put it in `.env` as `COINGECKO_API_KEY=...`
- Keep the Pro base URL: `COINGECKO_BASE_URL=https://pro-api.coingecko.com/api/v3`

**Without a key** the agent still runs on the keyless demo API
(`COINGECKO_BASE_URL=https://api.coingecko.com/api/v3`): trending coins,
market data, and SOL price work, but **all onchain endpoints (new pools,
token data, token prices) return 401 without a key** — so discovery is
limited to the trending watchlist and no tradeable mint is found. That is a
CoinGecko API limitation, verified live on 9 Dec 2026, not a bug in this
agent. With a key, new-pool discovery works end to end: new-pool parsing
is verified against a captured pro-API fixture (3 pools in
`tests/fixtures/new-pools-probe.json`).

### 2. Fund the devnet wallet (free test SOL only)

```bash
npm run faucet
```

This requests 2 SOL from the devnet faucet for a fresh keypair it generates
at `WALLET_KEYPAIR_PATH` (default `./wallet-devnet.json`, git-ignored).
**Note, verified 9 Dec 2026:** the devnet RPC faucet
(`requestAirdrop` on `api.devnet.solana.com`) currently answers
`410 Gone — "The RPC faucet is closed on this cluster"`, and the web faucet
at `https://faucet.solana.com` requires completing a browser captcha. So
`npm run faucet` may fail until then — fund the wallet in a browser at
faucet.solana.com instead (paste the wallet address printed by the command).
No real funds are ever involved on devnet.

### 3. Run it

```bash
npm run scan       # discovery + scoring only, no trades
npm run trade      # one full cycle on devnet (trade --once)
npm run daemon     # loop a cycle every CYCLE_MINUTES (default 15)
npm run report     # summary of the decision log + positions
npm run dashboard  # local dashboard at http://localhost:3000
npm test           # 50 unit tests (scoring, risk, gating, log format, discovery, reviewer fixes)
```

## How CoinGecko API is used

CoinGecko data is the core of the product — every number the agent acts on
comes from the API (base URL `https://pro-api.coingecko.com/api/v3`, key in
the `x-cg-pro-api-key` header, read from the environment at runtime and
never logged or committed).

| Endpoint | Used for |
| --- | --- |
| `GET /search/trending` | Trending coins (watchlist candidates) |
| `GET /coins/markets` (with `price_change_percentage=1h,24h,7d`) | Market cap, volume, 1h/24h/7d changes |
| `GET /coins/top_gainers_losers` | Top gainers (paid endpoint; graceful fallback to `[]` when unavailable) |
| `GET /onchain/networks/solana/new_pools` | New Solana pools — the tradeable candidates (mint, price, FDV, liquidity, pool age) |
| `GET /onchain/networks/solana/tokens/{address}` (`include=top_pools`) | Token price, FDV, market cap, top-pool liquidity |
| `GET /onchain/networks/solana/tokens/{address}/info` | Mint/freeze authority, GT score (risk flags) |
| `GET /onchain/simple/networks/solana/token_price/{addresses}` | Live prices for stop-loss checks on open positions |
| `GET /simple/price` (SOL/USD) | Portfolio valuation |

Two parsing facts that matter (found by reading real responses, not docs):
- Pool and token ids carry a `solana_` prefix (`solana_<mint>`); the raw
  mint address lives in `included[].attributes.address`.
- On the keyless demo API, every `/onchain/**` endpoint returns 401
  ("Requests without API key are not allowed for this endpoint").

**Attribution:** "Data by CoinGecko API" appears in the dashboard footer
and wherever market data is shown. **Scores are computed by Longtail
Scout from CoinGecko data — they are not CoinGecko fields.** That
disclaimer is in the UI, the CLI output, and this README, as the builder
kit requires.

## How Solana is used

- **Wallet:** a local devnet keypair (`@solana/web3.js` `Keypair`), loaded
  or generated on first run; only its public key is ever logged.
- **Execution:** trades settle on-chain. On devnet the SOL leg is a real
  signed transfer (wallet → agent vault on BUY, vault → wallet on
  SELL/stop-loss), confirmed on devnet, with the signature recorded in the
  decision log. On mainnet (double-gated) the agent routes a real swap
  through the **Jupiter Swap API v1** (`https://api.jup.ag/swap/v1/quote`
  + `/swap`), signing the returned versioned transaction with the wallet.
- **Token accounts:** the associated token account for a bought mint is
  derived with `@solana/spl-token` (`getAssociatedTokenAddress`).
- **Why the devnet token leg is ledger-tracked:** candidate mints exist
  only on mainnet, so there is no devnet AMM pool to swap against — a
  devnet swap of a mainnet mint is impossible in principle. The devnet
  trade therefore settles the SOL leg on-chain (real confirmed transaction)
  and tracks the token leg in the position ledger at the live CoinGecko
  price. This is stated in the code (`src/executor.ts`), in the decision
  log entry, and here — nothing is presented as a swap when it is not.
- **Verified live, 9 Dec 2026:** Jupiter v1 returns a real quote for
  SOL → mainnet USDC (0.04 SOL → 2,498,837 micro-USDC, Whirlpool route);
  the v6 host `quote-api.jup.ag` is unreachable from this environment, and
  the v1 API rejects the devnet USDC mint with HTTP 400
  (`outputMint cannot be parsed: WrongSize`) — so the devnet path uses the
  CoinGecko price and the code falls back gracefully. The devnet
  settlement transaction shape is verified offline: `buildAndVerifySignedTransfer`
  in `src/executor.ts` builds a transfer, signs it, and asserts
  `verifySignatures() === true` (covered by `tests/fixes.test.ts`, including
  a tamper-after-sign case that must fail verification); broadcast fails
  only on funds ("This account may not be used to pay transaction fees")
  because the devnet wallet is unfunded (see faucet note above).

## Scoring (0–100, transparent)

```
total = 0.40 * momentum + 0.30 * liquidity + 0.30 * risk
```

- **Momentum** — `clamp(50 + 2*chg24h% + 3*chg1h% + 0.3*chg7d%, 0, 100)`.
  Missing changes count as 0.
- **Liquidity** — `clamp(20 * log10(max(liquidityUsd, 1)), 0, 100)`, then
  +5 when 24h volume is >2× liquidity, −10 when it is <0.05× (stale
  pool). Unknown liquidity scores 0.
- **Risk** (higher = safer) — starts at 100, subtracts: mint authority
  still active −25; freeze authority still active −20; pool younger than
  24h −10; CoinGecko GT score <50 −10 (only when a GT score is present).
  Unknown fields are *not* penalised — absence of data is not evidence of
  risk. Holder concentration is *not* scored: the CoinGecko endpoints used
  here return only a holder count, never a top-10 share, so no
  concentration penalty can be filled from available data. When momentum,
  liquidity, and risk inputs are *all* unknown, the total is capped at 49
  and the candidate is forced to WATCH — unknown input never defaults to
  a buyable score.

Default buy threshold is **65** (`SCORE_BUY_THRESHOLD`). A worked example
from the live fixture run on 9 Dec 2026: LEANLAB — momentum 68.2,
liquidity 90, risk 90 → total **81.3**, above threshold (no buy executed —
see "Current status").

## Risk limits (all env-tunable, see `.env.example`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `MAX_TRADE_PCT` | 0.02 | Max 2% of portfolio per trade |
| `MAX_EXPOSURE_PCT` | 0.10 | Max 10% of portfolio in open positions |
| `STOP_LOSS_PCT` | 0.08 | Sell when price falls 8% below entry |
| `DAILY_LOSS_LIMIT_PCT` | 0.05 | Halt everything if the day's loss exceeds 5% |
| `MAX_MARKET_CAP_USD` | 50,000,000 | Discovery filter: skip above this cap |
| `MIN_LIQUIDITY_USD` | 10,000 | Discovery filter: skip below this liquidity |
| `JUPITER_SLIPPAGE_BPS` | 50 | Swap slippage tolerance, basis points |
| `MAX_PRICE_IMPACT_PCT` | 5 | Max Jupiter price impact (%) a mainnet swap accepts |

## Mainnet gating (read this before touching real funds)

Mainnet trading is **off by default** and can only be enabled when **both**
conditions hold:

```
SOLANA_NETWORK=mainnet-beta
LIVE_TRADING_CONFIRM=I_UNDERSTAND_REAL_FUNDS
```

If either is missing, any trade/daemon run refuses with a clear error and
exits non-zero (exit code 2, verified). There is no single-flag way to
enable it. The agent never holds real funds in this repo's workflow; the
devnet wallet is for test SOL only.

## Project layout

```
package.json            npm scripts (scan / trade / daemon / report / dashboard / test)
tsconfig.json
.env.example            every setting, placeholders only — no real keys
src/
  config.ts             env parsing + mainnet double-gate
  coingecko.ts          CoinGecko REST client (no SDK, key never logged)
  discovery.ts          trending + new pools + gainers + WATCH_MINTS -> candidates
  scoring.ts            the 40/30/30 formula
  risk.ts               position sizing, exposure, stop-loss, kill-switch
  executor.ts           Jupiter v1 swaps (mainnet) + devnet settlement (real tx)
  wallet.ts             keypair load/generate, balance, faucet
  agent.ts              one cycle: discover -> score -> decide -> execute
  logger.ts             append-only JSONL decision log + position state
  cli.ts                scan / trade --once / faucet / daemon / report / dashboard
  dashboard.ts          zero-dependency local dashboard server
public/index.html       dashboard UI (portfolio, positions, candidates, log)
tests/                  node:test suites (50 tests) + a real captured API fixture
docs/screenshots/       dashboard + CLI captures from real runs
```

`WATCH_MINTS` (comma-separated Solana mint addresses, env) lets you screen
specific tokens with live token data in addition to new pools.

## Current status (honest, 9 Dec 2026)

What is verified by real runs:

- `npm test`: **50/50 pass** (scoring math, risk limits, mainnet gating,
  decision-log format, discovery filters, live-response parsing against a
  real captured pro-API fixture).
- `npm run scan` against the live demo API: real trending coins scored and
  logged (e.g. IOTX 70 watchlist; QRL/AERO/HYPE filtered on market cap).
- Full `trade --once` cycle against the captured live new-pools fixture
  (LEANLAB 81.3, NEX AI 75.7, YO-YO 89.3 filtered on liquidity): decision
  pipeline, scoring, filters, and risk checks all run; the agent correctly
  **refused to trade because the devnet wallet holds 0 SOL** and logged
  the reason.
- Pro-API `new_pools` parsing verified against the captured fixture (3 pools).
- Jupiter v1 mainnet quote verified live (see above).
- Devnet settlement transactions built, signed, and signature-verified;
  broadcast fails only on missing funds.

What is **not** done yet (needs the owner / a browser):

- **No confirmed devnet trade transaction yet.** The wallet is unfunded
  because the RPC faucet is closed (410) and the web faucet needs a browser
  captcha. Fund the wallet at faucet.solana.com, then `npm run trade`
  executes a real devnet settlement and records the signature.
- **No stop-loss sale executed live yet** (needs an open position first).
- **Public GitHub repo** — to be created by the owner (repo URL pending
  above); nothing has been pushed anywhere.
- **Demo video (max 3 min)** — script in `VIDEO-SCRIPT.md`, to be recorded
  by the owner (screen recording + voiceover, no face).

## Screenshots

![Dashboard](docs/screenshots/01-dashboard.png)
*Local dashboard with live-scored candidates and the decision log.*

![Scan CLI](docs/screenshots/02-scan-cli.png)
*`npm run scan` — discovery + scoring, no trades.*

![Trade cycle](docs/screenshots/03-trade-cycle.png)
*`npm run trade` — one full cycle on devnet.*

![Report](docs/screenshots/04-report.png)
*`npm run report` — decision-log summary.*

## License

MIT. Market and onchain data by [CoinGecko API](https://www.coingecko.com/en/api).
