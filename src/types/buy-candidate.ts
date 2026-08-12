/**
 * BuyCandidate — typed contract for a stock candidate flowing through the
 * stock-selection → research-desk → trading-research pipeline.
 *
 * Replaces the ad-hoc field passing currently happening via prompt text and
 * markdown table parsing. One schema, threaded through every skill.
 *
 * Three layers, each a strict superset of the previous:
 *   1. CandidateIdentity   — bare identity (code, name, sector, type)
 *   2. DiscoveredCandidate — adds Phase 1 (CNINFO discovery) signals + scanner
 *                            timing/conviction
 *   3. EnrichedCandidate   — adds Phase 2 risk gates, fundamentals, microstructure,
 *                            sentiment, regime, policy. This is the input to
 *                            apply_buy_decision_gate.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Layer 1: Identity
// ---------------------------------------------------------------------------

export const StockTypeSchema = z.enum(['A-share', 'HK', 'US', 'CN-ADR']);
export type StockType = z.infer<typeof StockTypeSchema>;

export const CandidateIdentitySchema = z.object({
  code:      z.string().describe('Bare 6-digit code for A-shares (e.g. 600519); raw ticker for non-A-shares'),
  bare_code: z.string().describe('Always 6-digit for CNINFO calls; equals code for A-shares, null for non-A-shares').optional(),
  name:      z.string().describe('Company name in Chinese for A/HK, English for US'),
  sector:    z.string().describe('Sector name (industry classification)'),
  type:      StockTypeSchema,
});
export type CandidateIdentity = z.infer<typeof CandidateIdentitySchema>;

// ---------------------------------------------------------------------------
// Layer 2: Discovered (post-Phase-1)
// ---------------------------------------------------------------------------

export const TimingVerdictSchema = z.enum([
  'NOT_REFLECTED',     // Filing fresh, market hasn't priced it
  'EARLY_STAGE',       // Some price action but not exhausted
  'PARTIALLY_PRICED',  // Material move already happened
  'FULLY_PRICED',      // Move complete, no edge left
  'STALE',             // Filing too old to matter
]);
export type TimingVerdict = z.infer<typeof TimingVerdictSchema>;

export const ConvictionTierSchema = z.enum(['HIGH', 'MEDIUM', 'LOW']);
export type ConvictionTier = z.infer<typeof ConvictionTierSchema>;

export const DiscoveredCandidateSchema = CandidateIdentitySchema.extend({
  signals: z.array(z.string()).describe(
    'CNINFO signal types fired, e.g. ["增持×2", "业绩预增", "扭亏为盈"]'
  ),
  most_recent_filing_date:       z.string().describe('YYYY-MM-DD of the most recent triggering filing'),
  most_recent_filing_title:      z.string().nullish().describe('Title of the most recent filing (for context, optional)'),
  timing_verdict:                TimingVerdictSchema,
  scanner_conviction:            ConvictionTierSchema.describe('Phase 1 scanner conviction; refined by gate later'),
  price_change_since_filing_pct: z.number().describe('Cumulative price move % since the most recent filing'),
  turnaround_flag:               z.boolean().describe('True if signals include 扭亏为盈 — triggers loss-period exemptions'),
  scanner_score:                 z.number().nullish().describe('Optional raw scanner score for downstream weighting'),
});
export type DiscoveredCandidate = z.infer<typeof DiscoveredCandidateSchema>;

// ---------------------------------------------------------------------------
// Layer 3: Enriched (post-Phase-2 — input to apply_buy_decision_gate)
// ---------------------------------------------------------------------------

export const BookSignalSchema = z.enum([
  'STRONG_ACCUMULATION',
  'BUY_PRESSURE',
  'BALANCED',
  'SELL_PRESSURE',
  'STRONG_DISTRIBUTION',
  'UNKNOWN',
]);
export type BookSignal = z.infer<typeof BookSignalSchema>;

export const FundamentalsSchema = z.object({
  pe:                  z.number().nullable().describe('P/E TTM; negative = loss-making'),
  pb:                  z.number().nullable().describe('P/B; negative = negative equity'),
  roe_pct:             z.number().nullable().describe('Return on equity %, latest reported'),
  revenue_yoy_pct:     z.number().nullable().describe('Revenue YoY % most recent quarter'),
  net_profit_yoy_pct:  z.number().nullable().describe('Net profit YoY % most recent quarter; required for fundamental_deterioration flag'),
});
export type Fundamentals = z.infer<typeof FundamentalsSchema>;

export const MicrostructureSchema = z.object({
  current_price: z.number().describe('Latest trade or close price in CNY/HKD/USD per type'),
  prev_close:    z.number().nullable().describe('Prior close, for gap calc'),
  book_signal:   BookSignalSchema.describe('EOD L2 order book imbalance signal'),
  rsi_14:        z.number().nullable().describe('14-day RSI'),
  w52_pct:       z.number().nullable().describe('Position in 52-week range, 0% = low, 100% = high'),
  volume_ratio_20: z.number().nullable().describe('Today volume / 20d average; > 1.5 indicates conviction breakout'),
});
export type Microstructure = z.infer<typeof MicrostructureSchema>;

export const RiskSignalsSchema = z.object({
  unlock_45d_pct:           z.number().nullable().describe('% of float unlocking in next 45 days; > 5% triggers hard drop'),
  unlock_hard_exclude:      z.boolean().describe('From unlock_risk tool; mirrors hard_exclude flag'),
  new_pledge_count_180d:    z.number().describe('New pledge filings in 180d (excludes 解除/解质/到期 releases)'),
  insider_sell_count_90d:   z.number().describe('Insider 减持 filings in 90 days'),
  max_single_disposal_pct:  z.number().nullable().describe('Largest single disposal % of float in 90 days; > 3% triggers hard drop'),
});
export type RiskSignals = z.infer<typeof RiskSignalsSchema>;

export const SentimentSeveritySchema = z.enum([
  'CLEAR',     // No negative findings
  'MODERATE',  // 监管函/问询函/客户流失/行业限制/高管离职 — soft flag
  'SEVERE',    // 立案调查/财务造假/重大诉讼/产品召回/债务违约 — hard drop
]);
export type SentimentSeverity = z.infer<typeof SentimentSeveritySchema>;

export const SentimentSchema = z.object({
  severity: SentimentSeveritySchema,
  summary:  z.string().describe('One-line summary of negative findings; empty if CLEAR'),
});
export type Sentiment = z.infer<typeof SentimentSchema>;

export const PolicyTagSchema = z.enum(['TAILWIND', 'NEUTRAL', 'HEADWIND']);
export type PolicyTag = z.infer<typeof PolicyTagSchema>;

export const PolicyContextSchema = z.object({
  tag:   PolicyTagSchema,
  title: z.string().nullable().describe('gov.cn policy title that maps to the sector, if any'),
});
export type PolicyContext = z.infer<typeof PolicyContextSchema>;

export const RegimeTypeSchema = z.enum(['BULL', 'BEAR', 'RANGE', 'THEME_ROTATION', 'UNKNOWN']);
export type RegimeType = z.infer<typeof RegimeTypeSchema>;

export const RegimeContextSchema = z.object({
  type:       RegimeTypeSchema,
  confidence: z.number().min(0).max(1).describe('0-1 confidence in regime classification'),
});
export type RegimeContext = z.infer<typeof RegimeContextSchema>;

export const EnrichedCandidateSchema = DiscoveredCandidateSchema.extend({
  fundamentals:    FundamentalsSchema,
  microstructure: MicrostructureSchema,
  risk_signals:   RiskSignalsSchema,
  sentiment:      SentimentSchema,
  policy:         PolicyContextSchema.nullish().describe('Optional gov.cn policy context for this sector'),
  regime:         RegimeContextSchema.nullish().describe('Optional market regime context'),
});
export type EnrichedCandidate = z.infer<typeof EnrichedCandidateSchema>;
