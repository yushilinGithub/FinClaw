/**
 * ResearchVerdict — typed output of the trading-research-brief skill.
 *
 * Replaces the LLM-generated 22-field JSON block at the end of
 * trading-research-brief.md. The agent now calls emit_verdict(...) with
 * structured input that Zod validates, eliminating a class of parser-failure
 * bugs (smart quotes, trailing commas, included markdown fences).
 *
 * GatedVerdict wraps ResearchVerdict with the research-desk gate
 * decision (approved/watch/wait/rejected) — that wrapping is computed
 * deterministically in research-desk and does not need an LLM.
 */

import { z } from 'zod';
import {
  TimingVerdictSchema,
  BookSignalSchema,
  PolicyTagSchema,
  StockTypeSchema,
} from './buy-candidate.js';

// ---------------------------------------------------------------------------
// Verdict enums
// ---------------------------------------------------------------------------

export const ResearchStanceSchema = z.enum([
  'Bullish',
  'Cautiously bullish',
  'Neutral',
  'Cautiously bearish',
  'Bearish',
]);
export type ResearchStance = z.infer<typeof ResearchStanceSchema>;

export const ResearchViewSchema = z.enum([
  'Looks interesting',
  'Fair value',
  'Stretched',
  'Avoid',
]);
export type ResearchView = z.infer<typeof ResearchViewSchema>;

export const ConvictionLevelSchema = z.enum(['High', 'Medium', 'Low']);
export type ConvictionLevel = z.infer<typeof ConvictionLevelSchema>;

export const SentimentSignalSchema = z.enum(['Bullish', 'Neutral', 'Bearish']);
export type SentimentSignal = z.infer<typeof SentimentSignalSchema>;

// ---------------------------------------------------------------------------
// LLM-tolerant primitives
//
// LangChain's tool-schema serializer (Zod 4 → JSON Schema) throws on
// z.preprocess, so the schema sent to the LLM has to use plain types.
// z.coerce.number() unwraps to a plain `number` in JSON Schema but at runtime
// still accepts the stringly-typed numerics DeepSeek emits ("32.4" → 32.4).
// Same trick the front-gate tool uses.
//
// Trade-off: junk strings like "" or "N/A" no longer silently coerce to null —
// they fail validation and the agent gets a precise field-level error to retry.
// In practice DeepSeek emits a number, a numeric string, or `null` for missing
// metrics, so this is fine.
// ---------------------------------------------------------------------------
const nullableNumber = z.coerce.number().nullable();
const tolerantBookSignal = BookSignalSchema.nullable();

// ---------------------------------------------------------------------------
// ResearchVerdict — output of trading-research-brief
// ---------------------------------------------------------------------------

export const ResearchVerdictSchema = z.object({
  // Identity
  ticker:  z.string().describe('Bare 6-digit code for A-shares; raw ticker for non-A-shares'),
  company: z.string().describe('Company name'),
  type:    StockTypeSchema,
  sector:  z.string(),

  // Verdict
  verdict:    ResearchStanceSchema.describe('Research Manager final stance'),
  view:       ResearchViewSchema.describe('Derived from verdict — see mapping in trading-research-brief'),
  conviction: ConvictionLevelSchema,

  // Action guidance (consumed by research-desk gate logic)
  entry_zone: z.string().describe('Free-text entry guidance: "immediate" | "on pullback to ¥X" | "after catalyst confirmation" | "skip"'),
  // tolerantNumber: tolerates string-typed numbers AND silently maps NaN/Infinity
  // to a fallback. DeepSeek/Volcano emits stringified numbers and occasionally
  // `"undefined"` / `"null"` / `""` that coerce to NaN — without this, valid
  // verdicts get rejected at the schema layer. Same fix as front_gate_screen.
  stop_suggestion_pct: z.coerce.number().refine(Number.isFinite, 'must be a finite number').describe('Suggested stop-loss %; 8 default, 5 if elevated volatility'),

  // Synthesis (one-sentence each)
  bull_key:  z.string().describe('Single strongest bull argument with specific data point'),
  bear_key:  z.string().describe('Single strongest bear counter-argument with specific data point'),
  change_if: z.string().describe('Specific condition that would flip this verdict'),

  // Per-analyst signals
  peer_verdict:     z.string().describe('One-sentence peer comparison from fundamentals-analyst'),
  policy_signal:    PolicyTagSchema.describe('TAILWIND/NEUTRAL/HEADWIND from news-macro-analyst gov.cn findings'),
  sentiment_signal: SentimentSignalSchema.describe('Bullish/Neutral/Bearish from sentiment-analyst'),

  // Carried market data (extracted from analyst reports — not re-asked from LLM).
  // nullableNumber: coerces strings to numbers, then maps NaN/Infinity → null.
  // The agent often passes empty strings or "N/A" when an analyst report didn't
  // surface a particular metric; without this, the whole verdict gets rejected.
  pe:           nullableNumber,
  pb:           nullableNumber,
  rsi:          nullableNumber,
  // tolerantBookSignal: uppercases + maps any unknown value to UNKNOWN so the
  // entire verdict isn't rejected when the agent invents a label like
  // "STRONG ACCUMULATION" (with space) or "neutral".
  book_signal:  tolerantBookSignal,
  flow_15d_yi:  nullableNumber.describe('15-day cumulative net inflow in 亿 (CNY hundreds of millions)'),

  // Carried discovery context
  signals: z.array(z.string()).describe('CNINFO signals that flagged this stock'),
  timing:  TimingVerdictSchema,

  // Memory
  past_analysis: z.string().nullable().describe('Prior verdict and date if memory found, else null'),
});
export type ResearchVerdict = z.infer<typeof ResearchVerdictSchema>;

// ---------------------------------------------------------------------------
// GatedVerdict — research-desk's wrapper, adds the deterministic gate decision
// ---------------------------------------------------------------------------

export const GateDecisionLabelSchema = z.enum(['approved', 'watch', 'wait', 'rejected']);
export type GateDecisionLabel = z.infer<typeof GateDecisionLabelSchema>;

/**
 * Map ResearchStance → research-desk gate label.
 * Pure function; no LLM call needed.
 */
export function stanceToGate(stance: ResearchStance): GateDecisionLabel {
  switch (stance) {
    case 'Bullish':           return 'approved';
    case 'Cautiously bullish': return 'watch';
    case 'Neutral':           return 'wait';
    case 'Cautiously bearish': return 'rejected';
    case 'Bearish':           return 'rejected';
  }
}

/**
 * Suggested stop %, shrunk to 5 for the "watch" tier.
 */
export function effectiveStopPct(stance: ResearchStance, suggestedPct: number): number {
  return stance === 'Cautiously bullish' ? 5 : suggestedPct;
}

export const GatedVerdictSchema = ResearchVerdictSchema.extend({
  gate: GateDecisionLabelSchema.describe('Research-desk gate decision derived from verdict'),
});
export type GatedVerdict = z.infer<typeof GatedVerdictSchema>;
