/**
 * Agent cycle: discover -> score -> decide -> execute -> manage positions.
 *
 * One cycle:
 *  1. Load wallet + vault keypairs, SOL balance, SOL/USD price (CoinGecko).
 *  2. Portfolio value = SOL balance in USD + open positions marked to
 *     market at live CoinGecko prices (entry value only as a fallback
 *     when a live price is unavailable for a position).
 *  3. Stop-loss check on every open position at the live CoinGecko price.
 *     A triggered stop-loss sells immediately (devnet settlement or
 *     Jupiter on mainnet) and logs SELL_STOPLOSS. A failed sell leaves
 *     the position OPEN so it is retried next cycle — it is never marked
 *     closed on an error. A missing live price logs a SKIP per position
 *     and pauses new buys while exits are blind.
 *  4. Kill-switch: if the day's loss exceeds DAILY_LOSS_LIMIT_PCT, halt
 *     new buys (stop-loss exits above have already run).
 *  5. Discovery + scoring (live CoinGecko). The best-scoring tradeable
 *     candidate at or above SCORE_BUY_THRESHOLD, passing filters and
 *     exposure limits, is bought at most MAX_TRADE_PCT of the portfolio.
 *  6. Every candidate decision (BUY / SKIP / WATCH) is appended to the
 *     decision log with its full score breakdown.
 */

import { Connection, Keypair } from "@solana/web3.js";
import type { Config } from "./config.js";
import { isLiveTradingEnabled } from "./config.js";
import { CoinGeckoClient } from "./coingecko.js";
import { discover, applyFilters, type Candidate } from "./discovery.js";
import {
  appendDecision,
  loadPositions,
  savePositions,
  saveLastScan,
  openExposureUsd,
  type DecisionEntry,
  type Position,
} from "./logger.js";
import {
  tradeSizeUsd,
  exposureAllows,
  stopLossTriggered,
  dailyLossExceeded,
  pnlPct,
} from "./risk.js";
import {
  loadOrCreateKeypair,
  getSolBalance,
} from "./wallet.js";
import {
  executeDevnetBuy,
  executeDevnetSell,
  executeMainnetSwap,
  SOL_MINT,
  MAINNET_USDC_MINT,
  DEVNET_USDC_MINT,
  type ExecutedTrade,
} from "./executor.js";

export interface CycleResult {
  cycle: number;
  timestamp: string;
  network: string;
  portfolioUsd: number;
  solBalance: number;
  solPriceUsd: number | null;
  candidates: Candidate[];
  decisions: DecisionEntry[];
  openPositions: Position[];
  halted: boolean;
  haltReason: string | null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function runCycle(
  cfg: Config,
  cycle: number,
  opts: { trade: boolean },
): Promise<CycleResult> {
  const timestamp = new Date().toISOString();
  const client = new CoinGeckoClient({
    baseUrl: cfg.coingeckoBaseUrl,
    apiKey: cfg.coingeckoApiKey,
  });
  const connection = new Connection(cfg.solanaRpcUrl, "confirmed");
  const wallet = await loadOrCreateKeypair(cfg.walletKeypairPath);
  const vault = await loadOrCreateKeypair(`${cfg.dataDir}/vault-keypair.json`);

  const solBalance = await getSolBalance(connection, wallet.publicKey).catch(
    (err) => {
      console.warn(`[agent] balance lookup failed: ${(err as Error).message}`);
      return 0;
    },
  );
  let solPriceUsd: number | null = null;
  try {
    const prices = await client.getSimplePrice(["solana"]);
    solPriceUsd = prices.solana ?? null;
  } catch (err) {
    console.warn(`[agent] SOL price lookup failed: ${(err as Error).message}`);
  }
  const solValueUsd = solPriceUsd === null ? 0 : solBalance * solPriceUsd;

  let state = await loadPositions(cfg.dataDir);

  // Live prices for open positions, fetched once and reused for both
  // mark-to-market valuation and the stop-loss check.
  const openPositions = state.positions.filter((p) => p.status === "open");
  const livePrices: Record<string, number | null> = {};
  if (openPositions.length > 0) {
    try {
      const prices = await client.getTokenPrices(
        openPositions.map((p) => p.mint),
      );
      for (const p of openPositions) livePrices[p.mint] = prices[p.mint]?.usd ?? null;
    } catch (err) {
      console.warn(
        `[agent] live price lookup for positions failed: ${(err as Error).message}`,
      );
      for (const p of openPositions) livePrices[p.mint] = null;
    }
  }
  const mtmExposure = () => openExposureUsd(state, livePrices);
  const mtmPortfolio = () => solValueUsd + mtmExposure();

  if (state.date !== today()) {
    // New day: reset the kill-switch baseline to the current MTM value.
    state = {
      date: today(),
      dayStartPortfolioUsd: mtmPortfolio(),
      positions: state.positions,
    };
    await savePositions(cfg.dataDir, state);
  }
  if (state.dayStartPortfolioUsd === 0 && solValueUsd > 0) {
    state.dayStartPortfolioUsd = mtmPortfolio();
    await savePositions(cfg.dataDir, state);
  }
  let portfolioUsd = mtmPortfolio();
  const decisions: DecisionEntry[] = [];
  const log = async (e: DecisionEntry) => {
    decisions.push(e);
    await appendDecision(cfg.dataDir, e);
  };

  // Stop-loss management FIRST: a halted cycle must still exit losing
  // positions. The kill-switch below only blocks NEW buys.
  let exitBlind = false;
  if (openPositions.length > 0) {
    for (const pos of openPositions) {
      const current = livePrices[pos.mint];
      if (current === null || current === undefined) {
        // Price unavailable: do NOT skip silently. Log per position and
        // pause new buys while exits are blind.
        exitBlind = true;
        console.warn(
          `[agent] SKIP exit check ${pos.symbol}: no live price; position left open, new buys paused.`,
        );
        await log({
          timestamp, cycle, mint: pos.mint, symbol: pos.symbol, source: null,
          score: null, momentum: null, liquidity: null, risk: null,
          riskReasons: [],
          decision: "SKIP",
          reason:
            `Exit check skipped: no live CoinGecko price for ${pos.symbol}; ` +
            `stop-loss cannot be evaluated, position left open, new buys paused this cycle.`,
          amountUsd: pos.amountUsd, entryPriceUsd: pos.entryPriceUsd,
          txSignature: null, result: "exit-blind, no live price",
        });
        continue;
      }
      const change = pnlPct(pos.entryPriceUsd, current);
      console.log(
        `[agent] position ${pos.symbol}: entry $${pos.entryPriceUsd} -> ` +
          `$${current} (${change.toFixed(1)}%)`,
      );
      if (!stopLossTriggered(pos.entryPriceUsd, current, cfg)) continue;
      if (!opts.trade) {
        await log({
          timestamp, cycle, mint: pos.mint, symbol: pos.symbol, source: null,
          score: null, momentum: null, liquidity: null, risk: null,
          riskReasons: [],
          decision: "SELL_STOPLOSS",
          reason:
            `Stop-loss would trigger at $${current} (${change.toFixed(1)}% vs entry ` +
            `$${pos.entryPriceUsd}) but this was a scan-only run; position left open.`,
          amountUsd: pos.amountUsd, entryPriceUsd: pos.entryPriceUsd,
          txSignature: null, result: "scan-only, not executed",
        });
        continue;
      }
      // Execute the exit.
      const proceedsSol =
        solPriceUsd && solPriceUsd > 0
          ? (pos.amountTokens * current) / solPriceUsd
          : 0;
      let trade: ExecutedTrade | null = null;
      let error: string | null = null;
      try {
        if (cfg.solanaNetwork === "mainnet-beta") {
          // Real swap back to USDC on mainnet (double-gated).
          const lamports = Math.round(proceedsSol * 1_000_000_000);
          trade = await executeMainnetSwap(
            cfg, connection, wallet, pos.mint, MAINNET_USDC_MINT, lamports,
          );
        } else {
          trade = await executeDevnetSell(
            cfg, connection, vault, wallet.publicKey, proceedsSol,
          );
        }
      } catch (err) {
        error = (err as Error).message;
      }
      if (error || !trade) {
        // Sell FAILED: the position stays open and is retried next cycle.
        // Never mark it closed on an error.
        console.warn(
          `[agent] STOP-LOSS FAILED ${pos.symbol}: ${error ?? "unknown executor error"}; position left open.`,
        );
        await log({
          timestamp, cycle, mint: pos.mint, symbol: pos.symbol, source: null,
          score: null, momentum: null, liquidity: null, risk: null,
          riskReasons: [],
          decision: "SELL_STOPLOSS",
          reason:
            `Stop-loss sell FAILED for ${pos.symbol} at $${current} ` +
            `(${change.toFixed(1)}% vs entry): ${error ?? "unknown executor error"}. ` +
            `Position left OPEN and will be retried next cycle.`,
          amountUsd: pos.amountUsd, entryPriceUsd: pos.entryPriceUsd,
          txSignature: null, result: "execution-failed, position left open",
        });
        continue;
      }
      pos.status = "closed";
      pos.closePriceUsd = current;
      pos.closeTx = trade.signature;
      pos.closeReason = "stop-loss";
      pos.closedAt = timestamp;
      await savePositions(cfg.dataDir, state);
      await log({
        timestamp, cycle, mint: pos.mint, symbol: pos.symbol, source: null,
        score: null, momentum: null, liquidity: null, risk: null,
        riskReasons: [],
        decision: "SELL_STOPLOSS",
        reason:
          `Stop-loss: price fell ${Math.abs(change).toFixed(1)}% from entry ` +
          `$${pos.entryPriceUsd} to $${current} (limit ${(cfg.stopLossPct * 100).toFixed(0)}%).`,
        amountUsd: pos.amountUsd, entryPriceUsd: pos.entryPriceUsd,
        txSignature: trade.signature,
        result: trade.note ?? "sold",
      });
      console.log(
        `[agent] STOP-LOSS sold ${pos.symbol} tx=${trade.signature}`,
      );
    }
  }
  // Recompute after exits: closed positions no longer count.
  portfolioUsd = mtmPortfolio();

  // Kill-switch (after exits): halt NEW buys only.
  if (
    dailyLossExceeded(state.dayStartPortfolioUsd, portfolioUsd, cfg)
  ) {
    const reason =
      `Kill-switch: portfolio $${portfolioUsd.toFixed(2)} is more than ` +
      `${(cfg.dailyLossLimitPct * 100).toFixed(0)}% below the day-start ` +
      `$${state.dayStartPortfolioUsd.toFixed(2)}. New buys halted (stop-loss exits already ran).`;
    console.log(`[agent] ${reason}`);
    await log({
      timestamp, cycle, mint: null, symbol: "PORTFOLIO", source: null,
      score: null, momentum: null, liquidity: null, risk: null,
      riskReasons: [], decision: "HALT", reason, amountUsd: null,
      entryPriceUsd: null, txSignature: null, result: "halted",
    });
    return {
      cycle, timestamp, network: cfg.solanaNetwork, portfolioUsd,
      solBalance, solPriceUsd, candidates: [], decisions,
      openPositions: state.positions.filter((p) => p.status === "open"),
      halted: true, haltReason: reason,
    };
  }

  // Discovery + scoring.
  const candidates = await discover(client, cfg);
  const exposure = mtmExposure();
  let bought = false;

  for (const c of candidates) {
    const filter = applyFilters(c, cfg);
    const alreadyHeld = state.positions.some(
      (p) => p.status === "open" && p.mint === c.mint && c.mint !== null,
    );
    const base: Omit<DecisionEntry, "decision" | "reason" | "amountUsd" | "entryPriceUsd" | "txSignature" | "result"> = {
      timestamp, cycle, mint: c.mint, symbol: c.symbol, source: c.source,
      score: c.score?.total ?? null,
      momentum: c.score?.momentum ?? null,
      liquidity: c.score?.liquidity ?? null,
      risk: c.score?.risk ?? null,
      riskReasons: c.score?.reasons ?? [],
    };
    if (c.score?.allInputsUnknown) {
      await log({
        ...base, decision: "WATCH",
        reason:
          `All scoring inputs unknown (no price changes, no liquidity, no ` +
          `risk flags); total capped at ${c.score.total} — watch only, never a buy.`,
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "watchlist, inputs unknown",
      });
      continue;
    }
    if (!filter.pass) {
      await log({
        ...base, decision: "SKIP",
        reason: `Filtered out: ${filter.reasons.join("; ")}`,
        amountUsd: null, entryPriceUsd: null, txSignature: null,
        result: "filtered",
      });
      continue;
    }
    if (alreadyHeld) {
      await log({
        ...base, decision: "SKIP", reason: "Already holding this token.",
        amountUsd: null, entryPriceUsd: null, txSignature: null,
        result: "already-held",
      });
      continue;
    }
    if (!c.tradeable || c.mint === null) {
      await log({
        ...base, decision: "WATCH",
        reason:
          `Score ${c.score?.total ?? "?"} but no Solana mint from CoinGecko for ` +
          `this coin id; watchlist only, cannot trade.`,
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "watchlist",
      });
      continue;
    }
    if ((c.score?.total ?? 0) < cfg.scoreBuyThreshold) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `Score ${c.score?.total} below buy threshold ${cfg.scoreBuyThreshold}.`,
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "below-threshold",
      });
      continue;
    }
    if (!opts.trade) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `Score ${c.score?.total} passes threshold ${cfg.scoreBuyThreshold} ` +
          `but this was a scan-only run; no trade executed.`,
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "scan-only, no trade",
      });
      continue;
    }
    if (exitBlind) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `New buys paused this cycle: a stop-loss exit could not be priced ` +
          `(no live price for an open position), so buying blind is refused.`,
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "buy-paused, exit blind",
      });
      continue;
    }
    if (bought) {
      await log({
        ...base, decision: "SKIP",
        reason: "One buy per cycle; a trade already executed this cycle.",
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "one-buy-per-cycle",
      });
      continue;
    }
    const sizeUsd = tradeSizeUsd(portfolioUsd, cfg);
    if (portfolioUsd <= 0) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `Portfolio value is $0.00 — the devnet wallet holds no SOL. ` +
          `Fund it from the faucet (npm run faucet, or faucet.solana.com ` +
          `in a browser) before trading.`,
        amountUsd: sizeUsd, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "zero-portfolio",
      });
      continue;
    }
    if (!exposureAllows(exposure, sizeUsd, portfolioUsd, cfg)) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `Exposure cap: open $${exposure.toFixed(2)} + new $${sizeUsd.toFixed(2)} ` +
          `exceeds ${(cfg.maxExposurePct * 100).toFixed(0)}% of portfolio $${portfolioUsd.toFixed(2)}.`,
        amountUsd: sizeUsd, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "exposure-cap",
      });
      continue;
    }
    if (solPriceUsd === null || solPriceUsd <= 0 || c.priceUsd === null || c.priceUsd <= 0) {
      await log({
        ...base, decision: "SKIP",
        reason: "Missing live price (SOL or token); refusing to size a trade on stale data.",
        amountUsd: null, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "missing-price",
      });
      continue;
    }
    const sizeSol = sizeUsd / solPriceUsd;
    if (sizeSol > solBalance) {
      await log({
        ...base, decision: "SKIP",
        reason:
          `Trade size ${sizeSol.toFixed(4)} SOL exceeds wallet balance ` +
          `${solBalance.toFixed(4)} SOL (devnet faucet funds only).`,
        amountUsd: sizeUsd, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "insufficient-balance",
      });
      continue;
    }
    // Execute the buy.
    let trade: ExecutedTrade | null = null;
    let error: string | null = null;
    try {
      if (cfg.solanaNetwork === "mainnet-beta") {
        const lamports = Math.round(sizeSol * 1_000_000_000);
        trade = await executeMainnetSwap(
          cfg, connection, wallet, SOL_MINT, c.mint, lamports,
        );
      } else {
        trade = await executeDevnetBuy(
          cfg, connection, wallet, vault, c.mint, sizeSol,
        );
      }
    } catch (err) {
      error = (err as Error).message;
    }
    if (error || !trade) {
      await log({
        ...base, decision: "SKIP",
        reason: `Buy failed: ${error ?? "unknown executor error"}`,
        amountUsd: sizeUsd, entryPriceUsd: c.priceUsd, txSignature: null,
        result: "execution-failed",
      });
      continue;
    }
    const amountTokens = sizeUsd / c.priceUsd;
    state.positions.push({
      mint: c.mint, symbol: c.symbol, entryPriceUsd: c.priceUsd,
      amountTokens, amountUsd: sizeUsd, entryTx: trade.signature,
      openedAt: timestamp, status: "open", closePriceUsd: null,
      closeTx: null, closeReason: null, closedAt: null,
    });
    await savePositions(cfg.dataDir, state);
    bought = true;
    await log({
      ...base, decision: "BUY",
      reason:
        `Score ${c.score?.total} >= threshold ${cfg.scoreBuyThreshold}; ` +
        `size $${sizeUsd.toFixed(2)} (${(cfg.maxTradePct * 100).toFixed(0)}% of ` +
        `portfolio $${portfolioUsd.toFixed(2)}); network ${cfg.solanaNetwork}.`,
      amountUsd: sizeUsd, entryPriceUsd: c.priceUsd,
      txSignature: trade.signature, result: trade.note,
    });
    console.log(
      `[agent] BOUGHT ${c.symbol} $${sizeUsd.toFixed(2)} tx=${trade.signature}`,
    );
  }

  await saveLastScan(cfg.dataDir, {
    timestamp, cycle, network: cfg.solanaNetwork,
    portfolioUsd, solBalance, solPriceUsd,
    candidates: candidates.slice(0, 20),
    openPositions: state.positions.filter((p) => p.status === "open"),
    liveTrading: isLiveTradingEnabled(cfg),
  });

  return {
    cycle, timestamp, network: cfg.solanaNetwork, portfolioUsd,
    solBalance, solPriceUsd, candidates, decisions,
    openPositions: state.positions.filter((p) => p.status === "open"),
    halted: false, haltReason: null,
  };
}
