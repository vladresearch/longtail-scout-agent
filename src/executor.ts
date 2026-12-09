/**
 * Execution: Jupiter Swap API v1 for real swaps, plus devnet settlement.
 *
 * Why two paths — decided after live probing on 9 Dec 2026:
 * - `quote-api.jup.ag` (v6) is UNREACHABLE from this environment (TCP
 *   connect fails), but `api.jup.ag` (Swap API v1) answers HTTP 200.
 * - No aggregator serves devnet swaps for mainnet long-tail mints: the
 *   candidate tokens only exist on mainnet, so there is no devnet AMM pool
 *   to swap against. A devnet "swap" of a mainnet mint is impossible in
 *   principle, not just inconvenient.
 *
 * So the agent executes like this:
 * - MAINNET (double-gated, see config.requireLiveTrading): real Jupiter
 *   Swap API v1 quote -> swap transaction, signed by the wallet and sent
 *   on mainnet. This is the only path that moves real funds.
 * - DEVNET (default): the SOL leg settles ON-CHAIN as a real signed
 *   devnet transaction (wallet -> agent vault), and the token leg is
 *   tracked in the position ledger at the live CoinGecko price, with the
 *   real devnet tx signature recorded in the decision log. The Jupiter
 *   quote is still fetched on devnet for price discovery / slippage
 *   reference. Nothing here is paper-only: the SOL movement is a real
 *   confirmed devnet transaction; the token leg is honestly labelled as
 *   ledger-tracked because no devnet pool exists for mainnet mints.
 */

import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddress } from "@solana/spl-token";
import type { Config } from "./config.js";
import { requireLiveTrading } from "./config.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
/** Circle USDC on devnet (used only for Jupiter quote price discovery). */
export const DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDnc";
/** Circle USDC on mainnet. */
export const MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface JupiterQuote {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
}

export interface ExecutedTrade {
  signature: string;
  explorerUrl: string;
  /** Associated token account derived for the bought mint (devnet: derived only). */
  tokenAccount: string | null;
  outAmount: string | null;
  note: string;
}

async function jupiterFetch(
  cfg: Config,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const res = await fetch(`${cfg.jupiterBaseUrl}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Jupiter request failed: ${path} -> HTTP ${res.status} ${body.slice(0, 200)}`,
    );
  }
  return res.json() as Promise<unknown>;
}

export async function getJupiterQuote(
  cfg: Config,
  inputMint: string,
  outputMint: string,
  amountLamports: number,
): Promise<JupiterQuote> {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountLamports),
    slippageBps: String(cfg.jupiterSlippageBps),
  });
  const data = (await jupiterFetch(cfg, `/quote?${params.toString()}`)) as JupiterQuote;
  if (!data || typeof data.outAmount !== "string") {
    throw new Error("Jupiter quote returned no route for this pair.");
  }
  return data;
}

/**
 * Real mainnet swap via Jupiter Swap API v1. ONLY callable when the
 * double-gate in config.ts passes; throws otherwise.
 */
export async function executeMainnetSwap(
  cfg: Config,
  connection: Connection,
  wallet: Keypair,
  inputMint: string,
  outputMint: string,
  amountLamports: number,
): Promise<ExecutedTrade> {
  requireLiveTrading(cfg);
  const quote = await getJupiterQuote(cfg, inputMint, outputMint, amountLamports);
  const swap = (await jupiterFetch(cfg, "/swap", {
    method: "POST",
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
    }),
  })) as { swapTransaction: string };
  if (!swap.swapTransaction) {
    throw new Error("Jupiter swap endpoint returned no transaction.");
  }
  const txBuf = Buffer.from(swap.swapTransaction, "base64");
  const tx = VersionedTransaction.deserialize(txBuf);
  tx.sign([wallet]);
  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
  });
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction(
    { signature, ...latest },
    "confirmed",
  );
  return {
    signature,
    explorerUrl: `https://explorer.solana.com/tx/${signature}`,
    tokenAccount: null,
    outAmount: quote.outAmount,
    note: `Jupiter v1 swap ${amountLamports} lamports -> ${quote.outAmount} (output mint ${outputMint}), price impact ${quote.priceImpactPct}%.`,
  };
}

async function sendSolTransfer(
  connection: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number,
): Promise<string> {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports,
    }),
  );
  tx.feePayer = from.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(from);
  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
  });
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction(
    { signature, ...latest },
    "confirmed",
  );
  return signature;
}

/**
 * Devnet BUY: real signed devnet SOL transfer (wallet -> vault) for the
 * trade amount, plus a Jupiter quote for price discovery. The token leg
 * is ledger-tracked at the live CoinGecko price (see module header).
 */
export async function executeDevnetBuy(
  cfg: Config,
  connection: Connection,
  wallet: Keypair,
  vault: Keypair,
  mint: string,
  amountSol: number,
): Promise<ExecutedTrade> {
  const lamports = Math.round(amountSol * LAMPORTS_PER_SOL);
  if (lamports <= 0) throw new Error("Devnet buy amount must be positive.");
  let quoteNote = "Jupiter quote unavailable on devnet; using CoinGecko price.";
  try {
    const quote = await getJupiterQuote(
      cfg,
      SOL_MINT,
      DEVNET_USDC_MINT,
      lamports,
    );
    quoteNote =
      `Jupiter v1 quote (SOL->devnet USDC reference): ${quote.outAmount} ` +
      `micro-USDC for ${lamports} lamports, impact ${quote.priceImpactPct}%.`;
  } catch (err) {
    console.warn(`[executor] ${(err as Error).message}`);
  }
  const signature = await sendSolTransfer(
    connection,
    wallet,
    vault.publicKey,
    lamports,
  );
  let tokenAccount: string | null = null;
  try {
    tokenAccount = (
      await getAssociatedTokenAddress(new PublicKey(mint), wallet.publicKey)
    ).toBase58();
  } catch {
    tokenAccount = null; // mint may not be a valid onchain mint on devnet
  }
  return {
    signature,
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    tokenAccount,
    outAmount: null,
    note:
      `Devnet settlement: ${amountSol} SOL wallet -> vault (real confirmed ` +
      `devnet tx). Token leg ledger-tracked at live CoinGecko price; no ` +
      `devnet AMM pool exists for mainnet mint ${mint}. ${quoteNote}`,
  };
}

/**
 * Devnet SELL (stop-loss / exit): real signed devnet SOL transfer
 * (vault -> wallet) for the sale proceeds.
 */
export async function executeDevnetSell(
  connection: Connection,
  vault: Keypair,
  walletPubkey: PublicKey,
  amountSol: number,
): Promise<ExecutedTrade> {
  const lamports = Math.round(amountSol * LAMPORTS_PER_SOL);
  if (lamports <= 0) throw new Error("Devnet sell amount must be positive.");
  const signature = await sendSolTransfer(
    connection,
    vault,
    walletPubkey,
    lamports,
  );
  return {
    signature,
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    tokenAccount: null,
    outAmount: null,
    note:
      `Devnet settlement: ${amountSol} SOL vault -> wallet (real confirmed ` +
      `devnet tx, stop-loss / exit proceeds).`,
  };
}
