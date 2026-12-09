# VIDEO-SCRIPT.md — Longtail Scout Agent demo (max 3 minutes)

Format: screen recording + voiceover. No face on camera. Record the
terminal and the browser (dashboard). Keep every step visible; do not
fast-forward through a step the judges need to read.

Target: 2 min 45 sec. Timings below are guides — cut words, not steps.

---

## 0:00–0:15 — Hook (terminal + README)

Show the README header. Voiceover:

> "Longtail Scout is an autonomous trading agent for Solana long-tail
> tokens. It finds new tokens with the CoinGecko API, scores them with a
> formula you can read, and trades them on devnet with strict risk limits —
> and it logs every decision it makes."

## 0:15–0:45 — Setup (terminal)

Run, live:

```bash
npm install
cp .env.example .env
npm test
```

Voiceover (while tests run):

> "Setup is three commands. The key goes in .env and is never committed.
> Thirty-one tests cover the scoring math, the risk limits, and the
> mainnet safety gate."

Point at the test summary: 31 pass, 0 fail.

## 0:45–1:30 — Scan: live CoinGecko discovery (terminal)

Run, live:

```bash
npm run scan
```

Voiceover (while the output scrolls):

> "Scan pulls trending coins, new Solana pools, and top gainers from
> CoinGecko, live. Each candidate gets a score out of 100 — 40 percent
> momentum, 30 percent liquidity, 30 percent risk. The score is our
> formula, not a CoinGecko field, and the dashboard says so. Here a
> new pool scores 81.3, above our buy threshold of 65 — and a token with
> only five thousand dollars of liquidity is filtered out."

## 1:30–2:15 — Trade: one devnet cycle + decision log (terminal)

Run, live:

```bash
npm run trade
npm run report
```

Voiceover:

> "Trade runs one full cycle. It sizes the trade at 2 percent of the
> portfolio, caps total exposure at 10 percent, and checks a minus 8
> percent stop-loss against live CoinGecko prices. Every decision —
> buy, skip, stop-loss, halt — is appended to a JSONL log with the full
> score breakdown and the transaction signature. The report command
> summarises it."

Show `logs/decisions.jsonl` open in an editor for 5 seconds, one BUY or
SKIP entry visible with its score fields.

## 2:15–2:40 — Dashboard (browser)

Open `http://localhost:3000` (run `npm run dashboard` first if needed).

Voiceover:

> "The dashboard shows the portfolio, open positions, top candidates,
> and the latest decisions — with CoinGecko attribution on every data
> view."

## 2:40–2:55 — Safety (terminal)

Run, live:

```bash
SOLANA_NETWORK=mainnet-beta npm run trade --once
```

Voiceover (over the refusal error):

> "Mainnet is double-gated. Without both the mainnet flag and the
> explicit confirmation phrase, the agent refuses and exits. It never
> moves real funds by accident."

## 2:55 — Close (dashboard)

Voiceover:

> "Longtail Scout: live CoinGecko data in, transparent scores, risked
> trades out, and a log that proves every step. Code and setup are in
> the repo linked below."

End card: repo URL + "Data by CoinGecko API".

---

## Recording checklist

- [ ] Devnet wallet funded first (faucet.solana.com in a browser) so
      `npm run trade` shows a real BUY with a real devnet tx signature.
- [ ] Use the real CoinGecko Analyst key in `.env` (never show `.env` on
      screen; never `cat` it).
- [ ] Terminal font large enough to read at 1080p; dashboard at 1280×900.
- [ ] Keep the run under 3:00 — trim the setup section first if needed.
