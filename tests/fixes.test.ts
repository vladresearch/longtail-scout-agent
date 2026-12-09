import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { loadConfig } from "../src/config.js";
import { loadOrCreateKeypair } from "../src/wallet.js";
import { loadPositions, savePositions, openExposureUsd } from "../src/logger.js";
import { CoinGeckoClient } from "../src/coingecko.js";
import {
  verifyJupiterQuote,
  inspectSwapTransaction,
  buildAndVerifySignedTransfer,
  SOL_MINT,
  MAINNET_USDC_MINT,
  type JupiterQuote,
} from "../src/executor.js";

const goodQuote = (over: Partial<JupiterQuote> = {}): JupiterQuote => ({
  inputMint: SOL_MINT,
  inAmount: "40000000",
  outputMint: MAINNET_USDC_MINT,
  outAmount: "2498837",
  otherAmountThreshold: "2400000",
  swapMode: "ExactIn",
  slippageBps: 50,
  priceImpactPct: "1.2",
  ...over,
});

describe("config range validation", () => {
  it("rejects out-of-range env values", () => {
    assert.throws(() => loadConfig({ MAX_TRADE_PCT: "0" }), /MAX_TRADE_PCT/);
    assert.throws(() => loadConfig({ MAX_TRADE_PCT: "1.5" }), /MAX_TRADE_PCT/);
    assert.throws(() => loadConfig({ STOP_LOSS_PCT: "1" }), /STOP_LOSS_PCT/);
    assert.throws(() => loadConfig({ STOP_LOSS_PCT: "-0.1" }), /STOP_LOSS_PCT/);
    assert.throws(() => loadConfig({ JUPITER_SLIPPAGE_BPS: "0" }), /JUPITER_SLIPPAGE_BPS/);
    assert.throws(() => loadConfig({ JUPITER_SLIPPAGE_BPS: "10001" }), /JUPITER_SLIPPAGE_BPS/);
    assert.throws(() => loadConfig({ CYCLE_MINUTES: "0" }), /CYCLE_MINUTES/);
    assert.throws(() => loadConfig({ SCORE_BUY_THRESHOLD: "101" }), /SCORE_BUY_THRESHOLD/);
    assert.throws(() => loadConfig({ MAX_PRICE_IMPACT_PCT: "0" }), /MAX_PRICE_IMPACT_PCT/);
    assert.throws(() => loadConfig({ MAX_PRICE_IMPACT_PCT: "101" }), /MAX_PRICE_IMPACT_PCT/);
  });

  it("accepts boundary values", () => {
    assert.equal(loadConfig({ MAX_TRADE_PCT: "1" }).maxTradePct, 1);
    assert.equal(loadConfig({ STOP_LOSS_PCT: "0" }).stopLossPct, 0);
    assert.equal(loadConfig({ JUPITER_SLIPPAGE_BPS: "10000" }).jupiterSlippageBps, 10000);
    assert.equal(loadConfig({ MAX_PRICE_IMPACT_PCT: "5" }).maxPriceImpactPct, 5);
  });
});

describe("config RPC/network validation", () => {
  it("rejects a mainnet RPC under devnet and vice versa", () => {
    assert.throws(
      () => loadConfig({ SOLANA_NETWORK: "devnet", SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" }),
      /mainnet RPC on devnet/,
    );
    assert.throws(
      () => loadConfig({ SOLANA_NETWORK: "mainnet-beta", SOLANA_RPC_URL: "https://api.devnet.solana.com" }),
      /devnet RPC on mainnet/,
    );
  });

  it("accepts matching RPCs and the defaults", () => {
    assert.equal(loadConfig({}).solanaRpcUrl, "https://api.devnet.solana.com");
    assert.equal(
      loadConfig({ SOLANA_NETWORK: "mainnet-beta", SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" }).solanaRpcUrl,
      "https://api.mainnet-beta.solana.com",
    );
  });
});

describe("config WATCH_MINTS validation", () => {
  it("parses valid mints and rejects invalid ones", () => {
    const cfg = loadConfig({ WATCH_MINTS: SOL_MINT });
    assert.deepEqual(cfg.watchMints, [SOL_MINT]);
    assert.throws(() => loadConfig({ WATCH_MINTS: "not-a-mint" }), /Invalid WATCH_MINTS/);
    assert.throws(() => loadConfig({ WATCH_MINTS: "0x1234" }), /Invalid WATCH_MINTS/);
  });
});

describe("wallet corrupt-file handling", () => {
  it("throws on a corrupt keypair file and leaves it untouched", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scout-wallet-"));
    try {
      const file = path.join(dir, "wallet.json");
      await writeFile(file, "{not json", "utf8");
      await assert.rejects(() => loadOrCreateKeypair(file), /not valid JSON/);
      assert.equal(await readFile(file, "utf8"), "{not json");
      const names = await readdir(dir);
      assert.ok(names.some((n) => n.startsWith("wallet.json.corrupt-")), "backup copy expected");
      const badShape = path.join(dir, "bad.json");
      await writeFile(badShape, JSON.stringify([1, 2, 3]), "utf8");
      await assert.rejects(() => loadOrCreateKeypair(badShape), /corrupt/);
      assert.equal(await readFile(badShape, "utf8"), JSON.stringify([1, 2, 3]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still generates a keypair when the file is missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scout-wallet-"));
    try {
      const kp = await loadOrCreateKeypair(path.join(dir, "wallet.json"));
      assert.ok(kp.publicKey.toBase58().length >= 32);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("logger corrupt-state handling", () => {
  it("throws (with backup) on corrupt positions JSON instead of resetting", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "scout-pos-"));
    try {
      const dir = path.join(base, "data");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "positions.json"), "{oops", "utf8");
      await assert.rejects(() => loadPositions(dir), /corrupt JSON/);
      await writeFile(
        path.join(dir, "positions.json"),
        JSON.stringify({ date: "2026-12-09", dayStartPortfolioUsd: -5, positions: [] }),
        "utf8",
      );
      await assert.rejects(() => loadPositions(dir), /failed validation/);
      const names = await readdir(dir);
      assert.ok(names.some((n) => n.startsWith("positions.json.corrupt-")));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("mark-to-market exposure", () => {
  it("values open positions at live prices, falling back to entry value", () => {
    const state = {
      date: "2026-12-09",
      dayStartPortfolioUsd: 1000,
      positions: [
        { mint: "A", symbol: "A", entryPriceUsd: 1, amountTokens: 10, amountUsd: 10, entryTx: null, openedAt: "2026-12-09T00:00:00.000Z", status: "open" as const, closePriceUsd: null, closeTx: null, closeReason: null, closedAt: null },
        { mint: "B", symbol: "B", entryPriceUsd: 2, amountTokens: 5, amountUsd: 10, entryTx: null, openedAt: "2026-12-09T00:00:00.000Z", status: "open" as const, closePriceUsd: null, closeTx: null, closeReason: null, closedAt: null },
      ],
    };
    // A live at $0.50 -> $5; B has no live price -> entry $10.
    assert.equal(openExposureUsd(state, { A: 0.5 }), 15);
    assert.equal(openExposureUsd(state), 20);
  });
});

describe("coingecko NaN guard", () => {
  it("drops NaN prices from getSimplePrice", async () => {
    const fetchImpl = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ solana: { usd: NaN }, bitcoin: { usd: 90000 } }),
    })) as unknown as typeof fetch;
    const client = new CoinGeckoClient({ baseUrl: "https://example.invalid", apiKey: undefined, fetchImpl });
    const out = await client.getSimplePrice(["solana", "bitcoin"]);
    assert.deepEqual(out, { bitcoin: 90000 });
  });
});

describe("jupiter quote verification", () => {
  it("accepts a matching quote and rejects mismatches", () => {
    const cfg = loadConfig({});
    verifyJupiterQuote(cfg, goodQuote(), SOL_MINT, MAINNET_USDC_MINT, 40_000_000);
    assert.throws(
      () => verifyJupiterQuote(cfg, goodQuote({ outputMint: SOL_MINT }), SOL_MINT, MAINNET_USDC_MINT, 40_000_000),
      /outputMint mismatch/,
    );
    assert.throws(
      () => verifyJupiterQuote(cfg, goodQuote({ inputMint: MAINNET_USDC_MINT }), SOL_MINT, MAINNET_USDC_MINT, 40_000_000),
      /inputMint mismatch/,
    );
    assert.throws(
      () => verifyJupiterQuote(cfg, goodQuote({ slippageBps: 100 }), SOL_MINT, MAINNET_USDC_MINT, 40_000_000),
      /slippageBps mismatch/,
    );
    assert.throws(
      () => verifyJupiterQuote(cfg, goodQuote({ priceImpactPct: "9.9" }), SOL_MINT, MAINNET_USDC_MINT, 40_000_000),
      /price impact/,
    );
    assert.throws(
      () => verifyJupiterQuote(cfg, goodQuote({ outAmount: "" }), SOL_MINT, MAINNET_USDC_MINT, 40_000_000),
      /no route/,
    );
  });
});

describe("swap transaction inspection", () => {
  function buildTx(wallet: Keypair, includeAta: boolean): VersionedTransaction {
    const ata = getAssociatedTokenAddressSync(new PublicKey(MAINNET_USDC_MINT), wallet.publicKey);
    const tx = new Transaction();
    tx.feePayer = wallet.publicKey;
    tx.recentBlockhash = "11111111111111111111111111111111";
    tx.add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1000 }));
    if (includeAta) {
      tx.add(new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [{ pubkey: ata, isSigner: false, isWritable: true }],
        data: Buffer.alloc(0),
      }));
    }
    return new VersionedTransaction(tx.compileMessage());
  }

  it("passes a tx that involves the wallet and the output mint ATA", () => {
    const wallet = Keypair.generate();
    const programs = inspectSwapTransaction(buildTx(wallet, true), wallet, SOL_MINT, MAINNET_USDC_MINT);
    assert.ok(programs.length > 0);
  });

  it("refuses a tx that touches neither mint", () => {
    const wallet = Keypair.generate();
    assert.throws(
      () => inspectSwapTransaction(buildTx(wallet, false), wallet, SOL_MINT, MAINNET_USDC_MINT),
      /neither the input nor the output mint/,
    );
  });

  it("refuses a tx that does not involve the wallet", () => {
    const wallet = Keypair.generate();
    const other = Keypair.generate();
    assert.throws(
      () => inspectSwapTransaction(buildTx(other, true), wallet, SOL_MINT, MAINNET_USDC_MINT),
      /does not involve the wallet/,
    );
  });
});

describe("offline build+sign+verify", () => {
  it("buildAndVerifySignedTransfer returns true for a signed transfer", () => {
    const from = Keypair.generate();
    const to = Keypair.generate().publicKey;
    assert.equal(buildAndVerifySignedTransfer(from, to, 1000), true);
  });

  it("tampering after signing fails verification", () => {
    const from = Keypair.generate();
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1000 }),
    );
    tx.feePayer = from.publicKey;
    tx.recentBlockhash = "11111111111111111111111111111111";
    tx.sign(from);
    assert.equal(tx.verifySignatures(), true);
    // Tamper: change the lamports after signing.
    const data = tx.instructions[0].data;
    data.writeBigUInt64LE(BigInt(2000), 4);
    assert.equal(tx.verifySignatures(), false);
  });
});

describe("faucet script", () => {
  it("package.json has a faucet script calling the CLI", async () => {
    const pkg = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts.faucet, "node dist/src/cli.js faucet");
  });
});
