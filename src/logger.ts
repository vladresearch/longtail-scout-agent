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
  try {
    const raw = await fs.readFile(file, "utf8");
    return JSON.parse(raw) as PositionState;
  } catch {
    return {
      date: new Date().toISOString().slice(0, 10),
      dayStartPortfolioUsd: 0,
      positions: [],
    };
  }
}

export async function savePositions(
  dataDir: string,
  state: PositionState,
): Promise<void> {
  const file = positionsPath(dataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state, null, 2) + "\n", "utf8");
}

export function openExposureUsd(state: PositionState): number {
  return state.positions
    .filter((p) => p.status === "open")
    .reduce((sum, p) => sum + p.amountUsd, 0);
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
