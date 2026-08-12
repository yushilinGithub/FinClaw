/**
 * GateDecision — output of apply_buy_decision_gate.
 *
 * Encodes the deterministic part of the stock-selection Phase 2A/2B/2C rules:
 *   - hard drops      → mechanical AVOID
 *   - forced WAIT     → mechanical WAIT (no LLM judgment override)
 *   - conviction tier → modifiers from policy / fundamentals applied
 *   - rationale inputs → structured fields the LLM uses for the OPEN case
 *
 * The LLM still owns the BUY-vs-WAIT call when mechanical_verdict === 'OPEN'.
 * That is the genuinely ambiguous slice (catalyst quality, sentiment severity,
 * regime fit, peer comparability) — the part where deterministic rules are
 * brittle and an analyst's holistic read is the right tool.
 */

import { z } from 'zod';
import { ConvictionTierSchema } from './buy-candidate.js';

/**
 * Hard-drop rule identifiers. Each maps 1:1 to a row in the stock-selection
 * Phase 2A table. Mechanical → AVOID with no possible override.
 */
export const HardDropRuleSchema = z.enum([
  'unlock_45d_over_5pct',
  'pledge_2plus_180d',
  'insider_sell_3plus_90d',
  'large_single_disposal_over_3pct',
  'pe_negative_no_turnaround',
  'book_strong_distribution',
  'timing_fully_priced_or_stale',
  'sentiment_severe',
]);
export type HardDropRule = z.infer<typeof HardDropRuleSchema>;

/**
 * Soft-flag identifiers. Each maps 1:1 to a row in the stock-selection
 * Phase 2B table. Soft flags do not drop a stock; they accumulate into
 * conviction modifiers and into the LLM's holistic judgment.
 */
export const SoftFlagSchema = z.enum([
  'unlock_caution',
  'pledge_noted',
  'insider_selling_noted',
  'pe_stretched',
  'rsi_extended',
  'partially_priced',
  'roe_negative_turnaround',
  'distribution_watch',
  'financials_missing',
  'negative_sentiment_noted',
  'peg_stretched',
  'fundamental_deterioration',
  'progress_update_only',
  'policy_headwind',
  'policy_tailwind',
]);
export type SoftFlag = z.infer<typeof SoftFlagSchema>;

/**
 * Mechanical verdict — what the deterministic rules can decide on their own.
 *
 *   AVOID        — at least one hard drop fired; LLM cannot override
 *   FORCED_WAIT  — composite rule forces WAIT regardless of LLM read
 *                  (e.g. progress_update_only without other catalyst)
 *   OPEN         — soft flags only; LLM decides BUY vs WAIT holistically
 */
export const MechanicalVerdictSchema = z.enum(['AVOID', 'FORCED_WAIT', 'OPEN']);
export type MechanicalVerdict = z.infer<typeof MechanicalVerdictSchema>;

export const GateDecisionSchema = z.object({
  mechanical_verdict:    MechanicalVerdictSchema,
  hard_drops:            z.array(HardDropRuleSchema).describe('Hard drops that fired; empty unless mechanical_verdict === AVOID'),
  soft_flags:            z.array(SoftFlagSchema).describe('All soft flags fired (informational + conviction modifiers)'),
  forced_wait_reasons:   z.array(z.string()).describe('Plain-language reasons forcing WAIT; empty unless FORCED_WAIT'),
  conviction_modifier:   z.number().int().describe('Net tier shift: -1 for headwind, +1 for tailwind, etc. Applied to scanner_conviction.'),
  effective_conviction:  ConvictionTierSchema.describe('scanner_conviction after conviction_modifier applied (clamped HIGH..LOW)'),
  peg:                   z.number().nullable().describe('Computed P/E ÷ Revenue YoY%, when both > 0'),
  rationale_inputs:      z.record(z.string(), z.unknown()).describe('Structured snapshot of every value the gate inspected — for LLM holistic reasoning'),
});
export type GateDecision = z.infer<typeof GateDecisionSchema>;
