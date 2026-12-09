/**
 * Wallet: load or create a local devnet keypair file.
 *
 * The keypair file is git-ignored and must never be committed. It is only
 * ever used on devnet unless the mainnet double-gate in config.ts passes.
 * Only the public key is ever logged.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";

export async function loadOrCreateKeypair(
  filePath: string,
): Promise<Keypair> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const secret = Uint8Array.from(JSON.parse(raw) as number[]);
    const kp = Keypair.fromSecretKey(secret);
    console.log(`[wallet] loaded keypair ${kp.publicKey.toBase58()}`);
    return kp;
  } catch {
    const kp = Keypair.generate();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(Array.from(kp.secretKey)),
      { mode: 0o600, encoding: "utf8" },
    );
    console.log(
      `[wallet] generated NEW devnet keypair ${kp.publicKey.toBase58()} -> ${filePath}`,
    );
    console.log(
      "[wallet] fund it with devnet SOL from the faucet (free, testnet only).",
    );
    return kp;
  }
}

export async function getSolBalance(
  connection: Connection,
  pubkey: PublicKey,
): Promise<number> {
  const lamports = await connection.getBalance(pubkey, "confirmed");
  return lamports / LAMPORTS_PER_SOL;
}

/** Request a devnet airdrop (free test SOL). Throws if the faucet refuses. */
export async function requestDevnetAirdrop(
  connection: Connection,
  pubkey: PublicKey,
  sol = 1,
): Promise<string> {
  const sig = await connection.requestAirdrop(
    pubkey,
    Math.round(sol * LAMPORTS_PER_SOL),
  );
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction(
    { signature: sig, ...latest },
    "confirmed",
  );
  return sig;
}
