/**
 * Decision log (append-only JSONL) and position state.
 *
 * logs/decisions.jsonl — one JSON object per line, never rewritten:
 *   { timestamp, cycle, mint, symbol, source, score, momentum, liquidity,
 *     risk, riskReasons, decision, reason, amountUsd, entryPriceUsd,
 *     txSignature, result }
 * data/positions.json — current open/closed positions + day-start value
 *   for the kill-switch. Both live outside git (see .gitignore).
 */

import { promises as fs } from "node:fs";
import path from "node:path";

export type DecisionKind =
  | "BUY"
  | "SKIP"
  | "SELL_STOPLOSS"
  | "SELL"
  | "HALT"
  | "WATCH";

export interface DecisionEntry {
  timestamp: string;
  cycle: number;
  mint: string | null;
  symbol: string;
  source: string | null;
  score: number | null;
  momentum: number | null;
  liquidity: number | null;
  risk: number | null;
  riskReasons: string[];
  decision: DecisionKind;
  reason: string;
  amountUsd: number | null;
  entryPriceUsd: number | null;
  txSignature: string | null;
  result: string | null;
}

export interface Position {
  mint: string;
  symbol: string;
  entryPriceUsd: number;
  amountTokens: number;
  amountUsd: number;
  entryTx: string | null;
  openedAt: string;
  status: "open" | "closed";
  closePriceUsd: number | null;
  closeTx: string | null;
  closeReason: string | null;
  closedAt: string | null;
}

export interface PositionState {
  date: string;
  dayStartPortfolioUsd: number;
  positions: Position[];
}

export function logPath(dataDir: string): string {
  // dataDir is "<root>/data"; the log lives at "<root>/logs/decisions.jsonl".
  return path.join(path.dirname(dataDir), "logs", "decisions.jsonl");
}

export function positionsPath(dataDir: string): string {
  return path.join(dataDir, "positions.json");
}

export async function appendDecision(
  dataDir: string,
  entry: DecisionEntry,
): Promise<void> {
  const file = logPath(dataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(entry) + "\n", "utf8");
}

export async function readDecisions(
  dataDir: string,
  limit = 200,
): Promise<DecisionEntry[]> {
  const file = logPath(dataDir);
  try {
    const raw = await fs.readFile(file, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const entries: DecisionEntry[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        entries.push(JSON.parse(line) as DecisionEntry);
      } catch {
        // Skip a corrupt line rather than losing the whole log.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export async function loadPositions(
  dataDir: string,
): Promise<PositionState> {
  const file = positionsPath(dataDir);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        date: new Date().toISOString().slice(0, 10),
        dayStartPortfolioUsd: 0,
        positions: [],
      };
    }
    throw new Error(
      `Cannot read positions file ${file}: ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    await backupCorruptState(file, raw);
    throw new Error(
      `Positions file ${file} is corrupt JSON (${(err as Error).message}); ` +
        `a backup copy was saved next to it and the state was NOT reset.`,
    );
  }
  const state = validatePositionState(parsed);
  if (!state) {
    await backupCorruptState(file, raw);
    throw new Error(
      `Positions file ${file} failed validation (bad shape or out-of-range ` +
        `values); a backup copy was saved next to it and the state was NOT reset.`,
    );
  }
  return state;
}

async function backupCorruptState(file: string, raw: string): Promise<void> {
  const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    await fs.writeFile(backup, raw, "utf8");
  } catch {
    // Best-effort; the throw still protects the original file.
  }
}

function isFiniteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function validatePosition(p: unknown): p is Position {
  if (typeof p !== "object" || p === null) return false;
  const o = p as Record<string, unknown>;
  if (typeof o.mint !== "string" || o.mint.length === 0) return false;
  if (typeof o.symbol !== "string") return false;
  if (!isFiniteNonNegative(o.entryPriceUsd) || (o.entryPriceUsd as number) <= 0) return false;
  if (!isFiniteNonNegative(o.amountTokens)) return false;
  if (!isFiniteNonNegative(o.amountUsd)) return false;
  if (!(o.entryTx === null || typeof o.entryTx === "string")) return false;
  if (typeof o.openedAt !== "string") return false;
  if (o.status !== "open" && o.status !== "closed") return false;
  if (!(o.closePriceUsd === null || isFiniteNonNegative(o.closePriceUsd))) return false;
  if (!(o.closeTx === null || typeof o.closeTx === "string")) return false;
  if (!(o.closeReason === null || typeof o.closeReason === "string")) return false;
  if (!(o.closedAt === null || typeof o.closedAt === "string")) return false;
  return true;
}

function validatePositionState(parsed: unknown): PositionState | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) return null;
  if (!isFiniteNonNegative(o.dayStartPortfolioUsd)) return null;
  if (!Array.isArray(o.positions)) return null;
  if (!o.positions.every(validatePosition)) return null;
  return parsed as PositionState;
}

export async function savePositions(
  dataDir: string,
  state: PositionState,
): Promise<void> {
  const file = positionsPath(dataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state, null, 2) + "\n", "utf8");
}

/**
 * Open exposure in USD. With live prices, positions are marked to market
 * (amountTokens * live price); without them, entry value is used.
 * A live price of null/NaN falls back to entry value for that position.
 */
export function openExposureUsd(
  state: PositionState,
  livePrices?: Record<string, number | null>,
): number {
  return state.positions
    .filter((p) => p.status === "open")
    .reduce((sum, p) => {
      const live = livePrices?.[p.mint];
      const value =
        typeof live === "number" && Number.isFinite(live) && live > 0
          ? p.amountTokens * live
          : p.amountUsd;
      return sum + value;
    }, 0);
}

export async function saveLastScan(
  dataDir: string,
  payload: unknown,
): Promise<void> {
  const file = path.join(dataDir, "last-scan.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

export async function loadLastScan<T>(dataDir: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(path.join(dataDir, "last-scan.json"), "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
