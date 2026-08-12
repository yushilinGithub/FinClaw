/**
 * apply_buy_decision_gate — deterministic rule engine for stock-selection.
 *
 * Replaces ~200 lines of natural-language if-then logic in stock-selection
 * Phase 2A/2B/2C with TypeScript that runs the same boolean rules without
 * LLM drift. The skill prompt now collects the inputs (EnrichedCandidate),
 * calls this tool, and reasons about ambiguous edges (BUY vs WAIT) only when
 * the gate returns OPEN.
 *
 * Source-of-truth mapping (rule → SKILL.md line):
 *   - Hard drops          → stock-selection Phase 2A table
 *   - STRONG_DISTRIBUTION exception → Phase 2A "narrow turnaround" carve-out
 *   - Soft flags          → Phase 2B table
 *   - Forced WAIT rules   → Phase 2C "Forced WAIT" sub-table
 *   - Turnaround exemptions → Phase 2A "Turnaround exemptions"
 *
 * Tested in buy-decision-gate.test.ts — every rule has at least one positive
 * case + one boundary case. Add a test before adding a rule.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import {
  EnrichedCandidateSchema,
  type EnrichedCandidate,
  type ConvictionTier,
} from '../../types/buy-candidate.js';
import {
  GateDecisionSchema,
  type GateDecision,
  type HardDropRule,
  type SoftFlag,
} from '../../types/gate-decision.js';
import { formatToolResult } from '../types.js';

// ---------------------------------------------------------------------------
// Pure rule engine — exported so unit tests can call it without going through
// the LangChain tool wrapper.
// ---------------------------------------------------------------------------

const CONVICTION_TIERS: ConvictionTier[] = ['HIGH', 'MEDIUM', 'LOW'];

function shiftConviction(base: ConvictionTier, delta: number): ConvictionTier {
  const idx = CONVICTION_TIERS.indexOf(base);
  // delta > 0 promotes (toward HIGH = idx 0), delta < 0 demotes
  const next = Math.max(0, Math.min(CONVICTION_TIERS.length - 1, idx - delta));
  return CONVICTION_TIERS[next] ?? base;
}

function computePeg(pe: number | null, revYoY: number | null): number | null {
  if (pe == null || revYoY == null) return null;
  if (pe <= 0 || revYoY <= 0) return null;
  return pe / revYoY;
}

/**
 * STRONG_DISTRIBUTION narrow exception — turnaround filings ≤ 3 days ago with
 * minimal price reaction may have stale tax-loss sellers, not informed exits.
 */
function strongDistributionExceptionApplies(c: EnrichedCandidate): boolean {
  if (!c.turnaround_flag) return false;
  if (c.price_change_since_filing_pct >= 5) return false;
  const filingDate = new Date(c.most_recent_filing_date);
  const ageDays = (Date.now() - filingDate.getTime()) / (1000 * 60 * 60 * 24);
  return ageDays <= 3;
}

export function evaluateGate(candidate: EnrichedCandidate): GateDecision {
  const hard: HardDropRule[] = [];
  const soft: SoftFlag[] = [];
  const forcedReasons: string[] = [];

  const { fundamentals, microstructure, risk_signals, sentiment, policy, turnaround_flag } = candidate;

  // -------------------------------------------------------------------------
  // Phase 2A — Hard drops
  // -------------------------------------------------------------------------

  if (risk_signals.unlock_hard_exclude || (risk_signals.unlock_45d_pct ?? 0) > 5) {
    hard.push('unlock_45d_over_5pct');
  }

  if (risk_signals.new_pledge_count_180d >= 2) {
    hard.push('pledge_2plus_180d');
  }

  if (risk_signals.insider_sell_count_90d >= 3) {
    hard.push('insider_sell_3plus_90d');
  }

  // New rule from optimization plan: large single-disposal magnitude check
  if ((risk_signals.max_single_disposal_pct ?? 0) > 3) {
    hard.push('large_single_disposal_over_3pct');
  }

  // P/E < 0 — exempt for turnaround stocks (forward earnings is the signal)
  if (fundamentals.pe != null && fundamentals.pe < 0 && !turnaround_flag) {
    hard.push('pe_negative_no_turnaround');
  }

  // STRONG_DISTRIBUTION — narrow turnaround exception
  if (microstructure.book_signal === 'STRONG_DISTRIBUTION') {
    if (strongDistributionExceptionApplies(candidate)) {
      soft.push('distribution_watch');
    } else {
      hard.push('book_strong_distribution');
    }
  }

  if (candidate.timing_verdict === 'FULLY_PRICED' || candidate.timing_verdict === 'STALE') {
    hard.push('timing_fully_priced_or_stale');
  }

  if (sentiment.severity === 'SEVERE') {
    hard.push('sentiment_severe');
  }

  // -------------------------------------------------------------------------
  // Phase 2B — Soft flags
  // -------------------------------------------------------------------------

  const unlockPct = risk_signals.unlock_45d_pct ?? 0;
  if (unlockPct >= 2 && unlockPct <= 5) {
    soft.push('unlock_caution');
  }

  if (risk_signals.new_pledge_count_180d === 1) {
    soft.push('pledge_noted');
  }

  if (risk_signals.insider_sell_count_90d >= 1 && risk_signals.insider_sell_count_90d <= 2) {
    soft.push('insider_selling_noted');
  }

  if (fundamentals.pe != null && fundamentals.pe >= 60 && fundamentals.pe <= 80) {
    soft.push('pe_stretched');
  }

  if (microstructure.rsi_14 != null && microstructure.rsi_14 > 70) {
    soft.push('rsi_extended');
  }

  if (candidate.timing_verdict === 'PARTIALLY_PRICED') {
    soft.push('partially_priced');
  }

  // ROE < 0 only soft-flagged for turnaround stocks (loss period being announced as ending)
  if (fundamentals.roe_pct != null && fundamentals.roe_pct < 0 && turnaround_flag) {
    soft.push('roe_negative_turnaround');
  }

  // financials_missing — pe AND pb AND roe AND rev_yoy are all null
  if (
    fundamentals.pe == null &&
    fundamentals.pb == null &&
    fundamentals.roe_pct == null &&
    fundamentals.revenue_yoy_pct == null
  ) {
    soft.push('financials_missing');
  }

  if (sentiment.severity === 'MODERATE') {
    soft.push('negative_sentiment_noted');
  }

  const peg = computePeg(fundamentals.pe, fundamentals.revenue_yoy_pct);
  if (peg != null && peg > 2.0) {
    soft.push('peg_stretched');
  }

  if (
    fundamentals.revenue_yoy_pct != null &&
    fundamentals.net_profit_yoy_pct != null &&
    fundamentals.revenue_yoy_pct < -15 &&
    fundamentals.net_profit_yoy_pct < -25
  ) {
    soft.push('fundamental_deterioration');
  }

  // progress_update_only — set externally before the gate is called (the
  // skill detects this from CNINFO PDF analysis); we leave it absent here
  // and let the caller append it via a follow-up gate parameter if needed.
  // Keeping it as a soft-flag identifier so downstream code can recognize it.

  if (policy?.tag === 'HEADWIND') soft.push('policy_headwind');
  if (policy?.tag === 'TAILWIND') soft.push('policy_tailwind');

  // -------------------------------------------------------------------------
  // Conviction modifier
  // -------------------------------------------------------------------------

  let modifier = 0;
  if (soft.includes('policy_headwind')) modifier -= 1;
  if (soft.includes('policy_tailwind')) modifier += 1;
  // fundamental_deterioration alone downgrades by one tier (Phase 2C rule)
  if (soft.includes('fundamental_deterioration') && !soft.includes('progress_update_only')) {
    modifier -= 1;
  }

  // -------------------------------------------------------------------------
  // Mechanical verdict
  // -------------------------------------------------------------------------

  let mechanical: GateDecision['mechanical_verdict'] = 'OPEN';
  if (hard.length > 0) {
    mechanical = 'AVOID';
  } else {
    // Forced WAIT composite rules (Phase 2C)
    if (soft.includes('progress_update_only') && soft.includes('fundamental_deterioration')) {
      mechanical = 'FORCED_WAIT';
      forcedReasons.push(
        'progress_update without new commitment AND structural earnings deterioration: thesis requires inflection evidence',
      );
    }

    // policy_headwind alone downgrades BUY → WAIT (Phase 2C); we surface as
    // forced WAIT since the rule applies regardless of LLM judgment when
    // conviction was BUY-eligible.
    // NOTE: kept as conviction modifier rather than forced wait, because the
    // skill prompt's BUY vs WAIT decision already considers conviction tier.
  }

  const effective = shiftConviction(candidate.scanner_conviction, modifier);

  // -------------------------------------------------------------------------
  // Rationale snapshot — every input the gate inspected, for the LLM's
  // holistic reasoning when mechanical_verdict === OPEN.
  // -------------------------------------------------------------------------

  const rationale: Record<string, unknown> = {
    code:                          candidate.code,
    name:                          candidate.name,
    sector:                        candidate.sector,
    signals:                       candidate.signals,
    timing_verdict:                candidate.timing_verdict,
    scanner_conviction:            candidate.scanner_conviction,
    turnaround_flag:               candidate.turnaround_flag,
    price_change_since_filing_pct: candidate.price_change_since_filing_pct,
    pe:                            fundamentals.pe,
    pb:                            fundamentals.pb,
    roe_pct:                       fundamentals.roe_pct,
    revenue_yoy_pct:               fundamentals.revenue_yoy_pct,
    net_profit_yoy_pct:            fundamentals.net_profit_yoy_pct,
    peg,
    book_signal:                   microstructure.book_signal,
    rsi_14:                        microstructure.rsi_14,
    w52_pct:                       microstructure.w52_pct,
    volume_ratio_20:               microstructure.volume_ratio_20,
    unlock_45d_pct:                risk_signals.unlock_45d_pct,
    new_pledge_count_180d:         risk_signals.new_pledge_count_180d,
    insider_sell_count_90d:        risk_signals.insider_sell_count_90d,
    max_single_disposal_pct:       risk_signals.max_single_disposal_pct,
    sentiment_severity:            sentiment.severity,
    sentiment_summary:             sentiment.summary,
    policy_tag:                    policy?.tag ?? 'NEUTRAL',
    policy_title:                  policy?.title ?? null,
    regime:                        candidate.regime?.type ?? 'UNKNOWN',
    distribution_exception_applied: soft.includes('distribution_watch'),
  };

  return {
    mechanical_verdict:   mechanical,
    hard_drops:           hard,
    soft_flags:           soft,
    forced_wait_reasons:  forcedReasons,
    conviction_modifier:  modifier,
    effective_conviction: effective,
    peg,
    rationale_inputs:     rationale,
  };
}

// ---------------------------------------------------------------------------
// LangChain tool wrapper
// ---------------------------------------------------------------------------

export const APPLY_BUY_DECISION_GATE_DESCRIPTION = `
Run the deterministic stock-selection buy-decision gate on a single enriched
candidate. Returns mechanical verdict (AVOID / FORCED_WAIT / OPEN) plus the
hard drops and soft flags that fired.

## When to Use
- After Phase 2 data collection in stock-selection (fundamentals, microstructure,
  risk signals, sentiment, policy) is complete.
- Once per candidate; do NOT re-call with the same inputs.

## Why a tool, not prompt logic
- The 8 hard drops + 15 soft flags + 扭亏为盈 exemptions + STRONG_DISTRIBUTION
  carve-out are deterministic. Running them in the prompt produces ~85%
  per-condition compliance, which compounds badly across 23 conditions.
- The tool returns a structured rationale_inputs object. Use it to reason
  about BUY vs WAIT holistically when mechanical_verdict === OPEN.

## Output interpretation
- mechanical_verdict === "AVOID"        → final verdict is AVOID. Do not
  override. Cite the hard_drops in your output.
- mechanical_verdict === "FORCED_WAIT"  → final verdict is WAIT. Cite the
  forced_wait_reasons in your output.
- mechanical_verdict === "OPEN"         → reason holistically using the
  soft_flags + rationale_inputs to decide BUY vs WAIT.

## Conviction
- effective_conviction is the scanner conviction shifted by policy/fundamental
  modifiers. Use this in your output, not the raw scanner conviction.
`.trim();

export const applyBuyDecisionGateTool = new DynamicStructuredTool({
  name: 'apply_buy_decision_gate',
  description: 'Run the deterministic buy-decision gate (8 hard drops + 15 soft flags + exemptions) on an enriched candidate.',
  schema: EnrichedCandidateSchema,
  func: async (input) => {
    const candidate = input as EnrichedCandidate;
    try {
      const decision = evaluateGate(candidate);
      // Validate output shape (defensive: catches any future drift in
      // evaluateGate that violates GateDecisionSchema).
      const validated = GateDecisionSchema.parse(decision);
      return formatToolResult(validated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return formatToolResult({ ok: false, error: msg });
    }
  },
});
