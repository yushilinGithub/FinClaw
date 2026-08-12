/**
 * emit_verdict — structured-output tool for trading-research-brief.
 *
 * Replaces the LLM-generated 22-field JSON block at the end of the brief skill.
 * The agent calls this tool with each field as a separate parameter; Zod
 * validates the schema; we persist the verdict to scratchpad and return a
 * machine-readable confirmation that the orchestrator (research-desk) can read
 * directly without parsing free-form JSON out of the assistant message.
 *
 * Why not let the LLM write JSON directly?
 *   - Smart-quote substitution, trailing commas, and accidental markdown
 *     fences regularly break free-form JSON output in production.
 *   - Zod schema validation gives a precise error path when the LLM is
 *     missing a field, instead of a silent downstream parse failure.
 *   - Tool-call structured output is the Anthropic-recommended pattern for
 *     this exact case; see https://docs.claude.com/en/docs/build-with-claude/tool-use.
 *
 * Storage: .finclaw/scratchpad/verdicts/{ticker}-{YYYY-MM-DD}.json
 *   — research-desk reads from this directory in Step 5/6 instead of parsing
 *     the brief agent's text output.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ResearchVerdictSchema,
  type ResearchVerdict,
} from '../../types/research-verdict.js';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const VERDICTS_DIR = join(process.cwd(), '.finclaw', 'scratchpad', 'verdicts');

function persistVerdict(verdict: ResearchVerdict): string {
  mkdirSync(VERDICTS_DIR, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const fname = `${verdict.ticker}-${date}.json`;
  const path = join(VERDICTS_DIR, fname);
  writeFileSync(
    path,
    JSON.stringify({ ...verdict, generated_at: new Date().toISOString() }, null, 2),
    'utf-8',
  );
  return path;
}

export const EMIT_VERDICT_DESCRIPTION = `
Emit the final structured Research Verdict at the end of trading-research-brief.

## When to Use
- Final tool call in trading-research-brief Phase 6.
- ONE call per stock; never call twice for the same ticker in one run.
- Call this INSTEAD OF writing a JSON block in your response.

## Why
- Schema is validated by Zod — missing or malformed fields fail fast with a
  precise error, instead of breaking research-desk's downstream parser.
- Verdict persists to .finclaw/scratchpad/verdicts/{ticker}-{date}.json so the
  orchestrator can read it deterministically.
- Frees you from worrying about JSON formatting (commas, quotes, fences).

## Field guidance
- verdict: Bullish | Cautiously bullish | Neutral | Cautiously bearish | Bearish
- view: derived from verdict — "Looks interesting" (bullish), "Fair value"
  (neutral), "Stretched" (cautiously bearish), "Avoid" (bearish)
- conviction: High = one debate side dominant + analysts coherent; Medium =
  meaningful uncertainty; Low = closely matched debate or thin data
- entry_zone: free text — "immediate" | "on pullback to ¥X" | "after catalyst
  confirmation" | "skip"
- stop_suggestion_pct: 8 default; 5 if RSI > 68 or volatility flagged
- pe / pb / rsi / book_signal / flow_15d_yi: extract from analyst reports;
  pass null if the analyst did not provide it
- past_analysis: prior verdict and date string from memory_search, or null
`.trim();

export const emitVerdictTool = new DynamicStructuredTool({
  name: 'emit_verdict',
  description: 'Emit the final structured Research Verdict for trading-research-brief. Tool-call replacement for LLM-generated JSON.',
  schema: ResearchVerdictSchema,
  func: async (input) => {
    const verdict = input as ResearchVerdict;
    try {
      const path = persistVerdict(verdict);
      logger.info(`emit_verdict: persisted ${verdict.ticker} → ${path}`);
      return formatToolResult({
        ok: true,
        ticker: verdict.ticker,
        verdict: verdict.verdict,
        view: verdict.view,
        conviction: verdict.conviction,
        path,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`emit_verdict: persistence failed for ${verdict.ticker}: ${msg}`);
      return formatToolResult({
        ok: false,
        ticker: verdict.ticker,
        error: msg,
      });
    }
  },
});
