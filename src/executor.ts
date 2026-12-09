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
import { getAssociatedTokenAddress, getAssociatedTokenAddressSync } from "@solana/spl-token";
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
  verifyJupiterQuote(cfg, data, inputMint, outputMint, amountLamports);
  return data;
}

/**
 * Verify a Jupiter quote actually answers the request we sent, instead of
 * trusting only the outAmount string. Throws on any mismatch.
 */
export function verifyJupiterQuote(
  cfg: Config,
  data: JupiterQuote,
  inputMint: string,
  outputMint: string,
  amountLamports: number,
): void {
  if (!data || typeof data.outAmount !== "string" || !/^\d+$/.test(data.outAmount)) {
    throw new Error("Jupiter quote returned no route for this pair.");
  }
  if (data.inputMint !== inputMint) {
    throw new Error(
      `Jupiter quote inputMint mismatch: got ${data.inputMint}, expected ${inputMint}.`,
    );
  }
  if (data.outputMint !== outputMint) {
    throw new Error(
      `Jupiter quote outputMint mismatch: got ${data.outputMint}, expected ${outputMint}.`,
    );
  }
  if (data.slippageBps !== cfg.jupiterSlippageBps) {
    throw new Error(
      `Jupiter quote slippageBps mismatch: got ${data.slippageBps}, expected ${cfg.jupiterSlippageBps}.`,
    );
  }
  if (data.inAmount !== String(amountLamports)) {
    throw new Error(
      `Jupiter quote inAmount mismatch: got ${data.inAmount}, expected ${amountLamports}.`,
    );
  }
  const impact = Number(data.priceImpactPct);
  if (!Number.isFinite(impact)) {
    throw new Error("Jupiter quote has no numeric priceImpactPct; refusing to swap blind.");
  }
  if (impact > cfg.maxPriceImpactPct) {
    throw new Error(
      `Jupiter quote price impact ${impact}% exceeds MAX_PRICE_IMPACT_PCT ${cfg.maxPriceImpactPct}%.`,
    );
  }
}

/** Reject a devnet settlement if the connection is not a devnet RPC. */
export function assertDevnetConnection(cfg: Config, connection: Connection): void {
  if (cfg.solanaNetwork === "mainnet-beta") {
    throw new Error(
      "Devnet settlement refused: SOLANA_NETWORK is mainnet-beta.",
    );
  }
  let host = "";
  try {
    host = new URL(connection.rpcEndpoint).hostname.toLowerCase();
  } catch {
    throw new Error(
      `Devnet settlement refused: cannot parse RPC endpoint ${connection.rpcEndpoint}.`,
    );
  }
  if (host.includes("mainnet")) {
    throw new Error(
      `Devnet settlement refused: RPC host ${host} looks like mainnet.`,
    );
  }
}

/**
 * Inspect a deserialized Jupiter swap transaction BEFORE signing it.
 * Checks: at least one instruction; the wallet is an account on the tx;
 * the output (or input) mint's associated token account is among the tx
 * accounts, so the swap actually touches the token we asked for; every
 * program id parses as a real public key. Returns the program ids seen.
 */
export function inspectSwapTransaction(
  tx: VersionedTransaction,
  wallet: Keypair,
  inputMint: string,
  outputMint: string,
): string[] {
  const instructions = tx.message.compiledInstructions;
  if (instructions.length === 0) {
    throw new Error("Jupiter swap transaction has no instructions; refusing to sign.");
  }
  const keys = tx.message.staticAccountKeys;
  if (!keys.some((k) => k.equals(wallet.publicKey))) {
    throw new Error(
      "Jupiter swap transaction does not involve the wallet; refusing to sign.",
    );
  }
  const programIds: string[] = [];
  for (const ix of instructions) {
    const programId = keys[ix.programIdIndex];
    if (!programId) {
      throw new Error("Jupiter swap transaction has an instruction with no program id; refusing to sign.");
    }
    programIds.push(programId.toBase58());
  }
  const keySet = new Set(keys.map((k) => k.toBase58()));
  const atao = (mint: string): string | null => {
    try {
      // ATA derivation is synchronous via getAssociatedTokenAddressSync.
      return getAssociatedTokenAddressSync(new PublicKey(mint), wallet.publicKey).toBase58();
    } catch {
      return null;
    }
  };
  const outAta = atao(outputMint);
  const inAta = inputMint === SOL_MINT ? null : atao(inputMint);
  const touchesMint =
    keySet.has(outputMint) || keySet.has(inputMint) ||
    (outAta !== null && keySet.has(outAta)) ||
    (inAta !== null && keySet.has(inAta));
  if (!touchesMint) {
    throw new Error(
      "Jupiter swap transaction touches neither the input nor the output mint " +
        "(nor their associated token accounts); refusing to sign blind.",
    );
  }
  return programIds;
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
  if (new URL(cfg.solanaRpcUrl).hostname.toLowerCase().includes("devnet")) {
    throw new Error(
      "Mainnet swap refused: SOLANA_RPC_URL points at devnet while SOLANA_NETWORK=mainnet-beta.",
    );
  }
  if (new URL(connection.rpcEndpoint).hostname.toLowerCase().includes("devnet")) {
    throw new Error(
      "Mainnet swap refused: connected RPC looks like devnet while SOLANA_NETWORK=mainnet-beta.",
    );
  }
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
  // Inspect before signing: never blind-sign a swap transaction.
  const programIds = inspectSwapTransaction(tx, wallet, inputMint, outputMint);
  console.log(`[executor] swap tx programs: ${programIds.join(", ")}`);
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

/**
 * Build + sign a devnet SOL transfer OFFLINE and verify its signatures
 * without broadcasting. Returns true only when verifySignatures() passes.
 * Used by tests and by the README's settlement claim; nothing here moves
 * funds. A dummy blockhash is used because no RPC round-trip is needed to
 * prove the signature itself is valid.
 */
export function buildAndVerifySignedTransfer(
  from: Keypair,
  to: PublicKey,
  lamports: number,
): boolean {
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }),
  );
  tx.feePayer = from.publicKey;
  // 32 zero bytes as base58 — a syntactically valid blockhash, never broadcast.
  tx.recentBlockhash = "11111111111111111111111111111111";
  tx.sign(from);
  return tx.verifySignatures();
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
  assertDevnetConnection(cfg, connection);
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
  cfg: Config,
  connection: Connection,
  vault: Keypair,
  walletPubkey: PublicKey,
  amountSol: number,
): Promise<ExecutedTrade> {
  assertDevnetConnection(cfg, connection);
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
