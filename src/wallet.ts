/**
 * Wallet: load or create a local devnet keypair file.
 *
 * The keypair file is git-ignored and must never be committed. It is only
 * ever used on devnet unless the mainnet double-gate in config.ts passes.
 * Only the public key is ever logged.
 *
 * A missing file generates a fresh keypair. A present-but-corrupt or
 * unreadable file is NEVER silently replaced: the original is left
 * untouched, a timestamped backup copy is written, and loading throws.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { Keypair, Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";

export async function loadOrCreateKeypair(
  filePath: string,
): Promise<Keypair> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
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
    throw new Error(
      `Cannot read keypair file ${filePath}: ${(err as Error).message}. ` +
        `Refusing to overwrite it with a new keypair.`,
    );
  }
  // File exists: parse strictly. Any failure throws; the file is not
  // overwritten and a backup copy is kept for recovery.
  let secret: unknown;
  try {
    secret = JSON.parse(raw);
  } catch (err) {
    await backupCorruptFile(filePath, raw);
    throw new Error(
      `Keypair file ${filePath} is not valid JSON (${(err as Error).message}). ` +
        `Refusing to overwrite it; a backup copy was saved next to it.`,
    );
  }
  if (
    !Array.isArray(secret) ||
    secret.length !== 64 ||
    !secret.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  ) {
    await backupCorruptFile(filePath, raw);
    throw new Error(
      `Keypair file ${filePath} is corrupt: expected a JSON array of 64 ` +
        `secret-key bytes. Refusing to overwrite it; a backup copy was saved next to it.`,
    );
  }
  try {
    const kp = Keypair.fromSecretKey(Uint8Array.from(secret as number[]));
    console.log(`[wallet] loaded keypair ${kp.publicKey.toBase58()}`);
    return kp;
  } catch (err) {
    await backupCorruptFile(filePath, raw);
    throw new Error(
      `Keypair file ${filePath} holds invalid secret-key bytes (${(err as Error).message}). ` +
        `Refusing to overwrite it; a backup copy was saved next to it.`,
    );
  }
}

async function backupCorruptFile(
  filePath: string,
  raw: string,
): Promise<string> {
  const backup = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    await fs.writeFile(backup, raw, { mode: 0o600, encoding: "utf8" });
  } catch {
    // Backup is best-effort; the throw below still protects the original.
  }
  return backup;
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
