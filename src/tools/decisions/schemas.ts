/**
 * Decision schemas — one Zod schema per agent decision scope.
 *
 * These are the canonical contracts between sub-agents and their orchestrators.
 * Every scope here corresponds to one directory under:
 *   .finclaw/scratchpad/decisions/{scope}/{key}-{date}.json
 *
 * When adding a new scope:
 *   1. Add the schema here
 *   2. Add the scope literal to the ScopeSchema union
 *   3. Add a payload case in SCOPE_SCHEMAS in emit-decision.ts
 *   4. Update the relevant agent .md to call emit_decision instead of outputting JSON
 */

import { z } from 'zod';

// ── Source independence (Item 5) ───────────────────────────────────────────────

export const SourceKindSchema = z.enum([
  'tier1_wire',    // Xinhua, CCTV, People's Daily — counts as independent always
  'tier1_filing',  // CNINFO, CSRC, SZSE/SSE announcements — counts as independent always
  'tier2_press',   // 财联社, 第一财经, 21世纪, 证券时报, 中证报, 上证报 — counts as one source
  'tier3_social',  // Xueqiu, Weibo, Zhihu, Baijiahao, Toutiao self-media — does not count
]);

export const SourceSchema = z.object({
  domain:       z.string().describe('Source domain or outlet name, e.g. "财联社", "cninfo.com"'),
  url:          z.string().optional().describe('Article URL if available'),
  published_at: z.string().optional().describe('ISO timestamp or approximate time, e.g. "2026-05-06T14:32:00+08:00"'),
  kind:         SourceKindSchema,
});

export type Source = z.infer<typeof SourceSchema>;
export type SourceKind = z.infer<typeof SourceKindSchema>;

// ── Scope schemas ──────────────────────────────────────────────────────────────

/**
 * position_review — emitted by agents/position-reviewer.md
 * Replaces the "JSON block at the end of response" pattern.
 */
export const PositionReviewDecisionSchema = z.object({
  code:                z.string().describe('Bare 6-digit stock code'),
  name:                z.string().describe('Stock name in Chinese'),
  verdict:             z.enum(['HOLD', 'ADD', 'REDUCE', 'EXIT']),
  catalyst_status:     z.enum(['developing', 'stalled', 'priced_in', 'broken']),
  reason:              z.string().describe('One-sentence explanation of the verdict'),
  new_stop_suggestion: z.number().nullable().describe('Suggested new stop price in CNY, or null if unchanged'),
  stop_rationale:      z.string().nullable().describe('One sentence on why the stop was raised or held'),
  lock_in_flag:        z.boolean().describe('True if new_stop_suggestion > current stop_loss'),
  add_shares_suggestion: z.number().nullable().describe('Number of shares to add (100-lot); null if verdict is not ADD'),
  add_price_estimate:  z.number().nullable().describe('Approximate entry price for the add; null if not ADD'),
  add_rationale:       z.string().nullable().describe('One sentence on why to add; null if not ADD'),
  trigger:             z.string().optional().describe('The trigger condition that caused this review, e.g. "price_stress"'),
  extras:              z.record(z.string(), z.unknown()).optional().describe('Optional future fields'),
});

export type PositionReviewDecision = z.infer<typeof PositionReviewDecisionSchema>;

/**
 * intraday_catalyst — emitted by src/skills/intraday-catalyst-check/SKILL.md
 * Replaces the free-form "## Catalyst Verdict" markdown block.
 */
export const IntradayCatalystDecisionSchema = z.object({
  code:                 z.string().describe('Bare or prefixed stock code'),
  name:                 z.string().describe('Stock name in Chinese'),
  direction:            z.enum(['drop', 'spike']),
  magnitude:            z.number().describe('Intraday move percent (negative for drops)'),
  catalyst_found:       z.boolean(),
  severity:             z.enum(['MATERIAL', 'MINOR', 'NONE']),
  type:                 z.enum([
    'earnings_warning', 'regulatory', 'lawsuit', 'shareholder_action',
    'impairment', 'analyst_action', 'sector_policy', 'rumor', 'none',
  ]),
  summary:              z.string().describe('1–2 sentences citing source and date explicitly'),
  recommendation_hint:  z.enum(['SELL_CANDIDATE', 'MONITOR', 'NOISE']),
  sources:              z.array(SourceSchema).describe('All sources consulted; empty if none found'),
  recency_minutes:      z.number().nullable().describe(
    'Age in minutes of the most recent source at time of check. Null if sources could not be timestamped.',
  ),
  extras:               z.record(z.string(), z.unknown()).optional(),
});

export type IntradayCatalystDecision = z.infer<typeof IntradayCatalystDecisionSchema>;

// ── Scope registry ─────────────────────────────────────────────────────────────

export const ScopeSchema = z.enum([
  'position_review',
  'intraday_catalyst',
]);

export type Scope = z.infer<typeof ScopeSchema>;

export const SCOPE_SCHEMAS: Record<Scope, z.ZodTypeAny> = {
  position_review:   PositionReviewDecisionSchema,
  intraday_catalyst: IntradayCatalystDecisionSchema,
};
