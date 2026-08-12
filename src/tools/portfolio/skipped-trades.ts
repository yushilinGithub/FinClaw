/**
 * Skipped-trade tracking — append-only log of every WAIT and AVOID verdict.
 *
 * Written by: stock-selection (WAIT/AVOID outputs), research-desk (wait/rejected gate).
 * Read by:    skip-review skill (weekly Sunday session) — fetches current prices,
 *             computes returns since skip, compares against actual buys to calibrate
 *             the gate. Without this, WAIT/AVOID logic has no feedback signal.
 *
 * Storage: .finclaw/scratchpad/skipped-trades.jsonl — one JSON object per line.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const SKIPPED_FILE = join(process.cwd(), '.finclaw', 'scratchpad', 'skipped-trades.jsonl');

export interface SkippedTradeEntry {
  ts: string;
  date: string;
  code: string;
  name: string;
  sector: string;
  verdict: 'WAIT' | 'AVOID' | 'wait' | 'rejected';
  reason: string;
  price_at_skip: number;
  signals: string[];
  timing: 'NOT_REFLECTED' | 'EARLY_STAGE' | 'PARTIALLY_PRICED' | 'UNKNOWN';
  source: 'stock-selection' | 'research-desk';
}

export function writeSkippedTrade(entry: Omit<SkippedTradeEntry, 'ts' | 'date'>): void {
  try {
    mkdirSync(join(process.cwd(), '.finclaw', 'scratchpad'), { recursive: true });
    const now = new Date();
    const line = JSON.stringify({
      ts: now.toISOString(),
      date: now.toISOString().slice(0, 10),
      ...entry,
    });
    appendFileSync(SKIPPED_FILE, line + '\n', 'utf-8');
  } catch {
    // Tracking failure must never crash the main flow
  }
}

export const TRACK_SKIPPED_TRADE_DESCRIPTION = `
Log a stock that was screened but not bought, with the reason. Used for gate calibration.

## When to Use
- After stock-selection produces a WAIT or AVOID verdict — log every one of them
- After research-desk gates a candidate as "wait" or "rejected" — log it
- Never log: AVOID stocks where the verdict was a hard rule that doesn't depend on judgment
  (those don't carry calibration signal). DO log: WAIT verdicts where the agent had to
  make a judgment call about timing or risk

## Notes
- Call is fire-and-forget — always succeeds (errors are silently ignored)
- One call per stock per session — do not log the same stock twice in one run
- The skip-review skill reads these entries weekly to compute outcome vs bought stocks
`.trim();

export const trackSkippedTradeTool = new DynamicStructuredTool({
  name: 'track_skipped_trade',
  description: 'Log a stock that was screened but not bought. Fire-and-forget.',
  schema: z.object({
    code: z.string().describe('Bare 6-digit stock code'),
    name: z.string().describe('Stock name in Chinese'),
    sector: z.string().describe('Sector name'),
    verdict: z.enum(['WAIT', 'AVOID', 'wait', 'rejected']).describe('Skip verdict from screener or research desk'),
    reason: z.string().describe('One-sentence reason — the specific rule that fired or soft-flag combination'),
    price_at_skip: z.number().describe('Current price in CNY at the moment of skip decision'),
    signals: z.array(z.string()).describe('CNINFO signals or catalyst tags present at skip time'),
    timing: z.enum(['NOT_REFLECTED', 'EARLY_STAGE', 'PARTIALLY_PRICED', 'UNKNOWN']).describe('Timing verdict if available'),
    source: z.enum(['stock-selection', 'research-desk']).describe('Which pipeline produced the skip'),
  }),
  func: async (input) => {
    writeSkippedTrade(input as Omit<SkippedTradeEntry, 'ts' | 'date'>);
    return formatToolResult({ logged: true, code: input.code, verdict: input.verdict });
  },
});
