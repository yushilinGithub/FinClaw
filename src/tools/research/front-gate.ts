/**
 * front_gate_screen — fast-fail pre-flight check for stock candidates.
 *
 * Runs cheap, structural disqualification checks BEFORE any analyst agent is
 * spawned. Blocks ST / *ST / suspended / illiquid / delisting-risk names so
 * we don't burn ~50K tokens of analyst time on a stock that will hit the
 * hard drop on the cheapest possible check.
 *
 * Designed for batch use: the caller passes an array of {code, name,
 * current_price, volume, market_cap_yi}; the tool returns per-stock
 * {ok, blockers[]}. Stocks with empty blockers proceed; stocks with any
 * blocker are dropped from the candidate list.
 *
 * This is intentionally narrow — only reasons that are obvious from name
 * + price + volume + market cap. Anything fundamental (e.g. financial
 * distress without ST tag) belongs in apply_buy_decision_gate, not here.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

// DeepSeek/Volcano frequently emits numeric tool args as JSON strings (e.g. "30"
// instead of 30). Strict z.number() rejects them, sending the agent into an
// unrecoverable retry loop. z.coerce.number() accepts both forms safely.
const numLike = z.coerce.number();
const FrontGateInputSchema = z.object({
  candidates: z.array(z.object({
    code:           z.string().describe('Bare 6-digit code (or full ticker for non-A-share)'),
    name:           z.string().describe('Stock display name; ST/*ST tag is read from this field'),
    current_price:  numLike.nullable().describe('Latest price; null if unknown'),
    volume_today:   numLike.nullable().describe('Today turnover volume in shares; null/0 indicates suspension'),
    market_cap_yi:  numLike.nullable().describe('Total market cap in 亿 CNY; null if unknown'),
    is_trading_halted: z.boolean().nullish().describe('Optional explicit halt flag if the upstream tool exposes it'),
  })).min(1),
  min_market_cap_yi: numLike.nullish().describe('Minimum market cap in 亿 (default 30 — matches scanner default)'),
});
type FrontGateInput = z.infer<typeof FrontGateInputSchema>;

const BlockerSchema = z.enum([
  'st_tag',                 // Name contains ST
  'star_st_tag',            // Name contains *ST — delisting risk
  'trading_halted',         // is_trading_halted=true OR volume_today=0
  'price_unavailable',      // current_price null/0/NaN — data feed issue
  'below_min_market_cap',   // market_cap_yi < min_market_cap_yi
  'name_blacklist',         // Reserved for future hand-curated blocks (e.g. specific suspended names)
]);
type Blocker = z.infer<typeof BlockerSchema>;

interface CandidateResult {
  code:     string;
  name:     string;
  ok:       boolean;
  blockers: Blocker[];
}

// ---------------------------------------------------------------------------
// Pure function — exported for unit tests
// ---------------------------------------------------------------------------

export function evaluateFrontGate(input: FrontGateInput): CandidateResult[] {
  const minCap = input.min_market_cap_yi ?? 30;

  return input.candidates.map((c) => {
    const blockers: Blocker[] = [];

    // ST detection — *ST is the delisting-risk variant; check it first to
    // avoid double-tagging as plain ST. Chinese listings put the tag at the
    // very start (e.g. "ST国华", "*ST苏宁") with no space before the body.
    const trimmed = c.name.trim();
    if (/^\*\s*ST/i.test(trimmed)) {
      blockers.push('star_st_tag');
    } else if (/^ST(\s|[^\w])/i.test(trimmed) || /^ST$/i.test(trimmed)) {
      blockers.push('st_tag');
    }

    // Trading halt
    if (c.is_trading_halted === true) {
      blockers.push('trading_halted');
    } else if (c.volume_today != null && c.volume_today === 0) {
      blockers.push('trading_halted');
    }

    // Price availability
    if (c.current_price == null || c.current_price <= 0 || Number.isNaN(c.current_price)) {
      blockers.push('price_unavailable');
    }

    // Market cap floor
    if (c.market_cap_yi != null && c.market_cap_yi < minCap) {
      blockers.push('below_min_market_cap');
    }

    return {
      code:     c.code,
      name:     c.name,
      ok:       blockers.length === 0,
      blockers,
    };
  });
}

// ---------------------------------------------------------------------------
// LangChain tool wrapper
// ---------------------------------------------------------------------------

export const FRONT_GATE_DESCRIPTION = `
Fast-fail pre-flight screen for stock candidates. Blocks ST / *ST / suspended /
illiquid / undersized names BEFORE any analyst agent is spawned.

## When to Use
- Right after the scanner / discovery phase produces a candidate list, before
  any per-stock data fetch or analyst dispatch.
- One call per batch — pass the full candidate array.

## Why
- A single full analyst pipeline costs ~50K tokens. Blocking an ST stock at
  this gate saves that entire spend per dud candidate.
- The checks here use only name + price + volume + market cap — already
  available from any scanner. No extra API calls.

## Output interpretation
- Each candidate gets {ok: bool, blockers: []}.
- Pass through stocks where ok === true to the next phase.
- Drop or AVOID-tag stocks with any blocker; cite the blockers in output.

## Block reasons
- st_tag                  — name contains ST: regulatory caution
- star_st_tag             — name contains *ST: delisting risk; hard drop
- trading_halted          — explicit halt flag, or zero volume today
- price_unavailable       — null/zero/NaN price; data integrity issue
- below_min_market_cap    — under min_market_cap_yi (default 30 亿)
- name_blacklist          — reserved for hand-curated blocks
`.trim();

export const frontGateScreenTool = new DynamicStructuredTool({
  name: 'front_gate_screen',
  description: 'Fast-fail pre-flight screen blocking ST/*ST/suspended/illiquid candidates before analyst spawn.',
  schema: FrontGateInputSchema,
  func: async (input) => {
    try {
      const results = evaluateFrontGate(input as FrontGateInput);
      const passed = results.filter((r) => r.ok).map((r) => r.code);
      const blocked = results.filter((r) => !r.ok);
      return formatToolResult({
        passed_codes: passed,
        blocked,
        results,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return formatToolResult({ ok: false, error: msg });
    }
  },
});
