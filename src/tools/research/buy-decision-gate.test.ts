/**
 * Unit tests for evaluateGate — covers every hard drop, every soft flag,
 * and the structural exemptions (turnaround flag, STRONG_DISTRIBUTION
 * narrow carve-out).
 *
 * One positive case per rule, plus boundary cases for thresholded rules
 * (e.g. PE 60 vs 59, unlock 5% vs 5.01%, pledge count 1 vs 2).
 */

import { describe, test, expect } from 'bun:test';
import { evaluateGate } from './buy-decision-gate.js';
import type { EnrichedCandidate } from '../../types/buy-candidate.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function dayString(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function makeCandidate(overrides: Partial<EnrichedCandidate> = {}): EnrichedCandidate {
  return {
    code: '600519',
    name: '贵州茅台',
    sector: '食品饮料',
    type: 'A-share',
    signals: ['增持×2'],
    most_recent_filing_date: dayString(2),
    timing_verdict: 'NOT_REFLECTED',
    scanner_conviction: 'HIGH',
    price_change_since_filing_pct: 1.2,
    turnaround_flag: false,
    fundamentals: {
      pe: 25,
      pb: 8,
      roe_pct: 22,
      revenue_yoy_pct: 18,
      net_profit_yoy_pct: 20,
    },
    microstructure: {
      current_price: 1700,
      prev_close: 1690,
      book_signal: 'BUY_PRESSURE',
      rsi_14: 55,
      w52_pct: 60,
      volume_ratio_20: 1.1,
    },
    risk_signals: {
      unlock_45d_pct: 0,
      unlock_hard_exclude: false,
      new_pledge_count_180d: 0,
      insider_sell_count_90d: 0,
      max_single_disposal_pct: 0,
    },
    sentiment: {
      severity: 'CLEAR',
      summary: '',
    },
    policy: { tag: 'NEUTRAL', title: null },
    regime: { type: 'BULL', confidence: 0.7 },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Baseline: clean candidate → OPEN, no flags
// ---------------------------------------------------------------------------

describe('evaluateGate — clean baseline', () => {
  test('clean candidate returns OPEN with no flags', () => {
    const result = evaluateGate(makeCandidate());
    expect(result.mechanical_verdict).toBe('OPEN');
    expect(result.hard_drops).toEqual([]);
    expect(result.soft_flags).toEqual([]);
    expect(result.effective_conviction).toBe('HIGH');
  });
});

// ---------------------------------------------------------------------------
// Hard drops
// ---------------------------------------------------------------------------

describe('evaluateGate — hard drops', () => {
  test('unlock > 5% in 45d fires hard drop', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 6,
        unlock_hard_exclude: false, // even if upstream tool didn't set the flag
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.mechanical_verdict).toBe('AVOID');
    expect(r.hard_drops).toContain('unlock_45d_over_5pct');
  });

  test('unlock_hard_exclude flag alone fires hard drop (even if pct is null)', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: null,
        unlock_hard_exclude: true,
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.hard_drops).toContain('unlock_45d_over_5pct');
  });

  test('unlock at exactly 5% is NOT a hard drop (boundary)', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 5,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.hard_drops).not.toContain('unlock_45d_over_5pct');
    // 5% is in the 2-5 range, so unlock_caution should fire instead
    expect(r.soft_flags).toContain('unlock_caution');
  });

  test('2 new pledges in 180d fires hard drop', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 0,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 2,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.hard_drops).toContain('pledge_2plus_180d');
  });

  test('1 new pledge is soft flag, not hard drop', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 0,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 1,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.hard_drops).not.toContain('pledge_2plus_180d');
    expect(r.soft_flags).toContain('pledge_noted');
  });

  test('3+ insider sells fires hard drop', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 0,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 3,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.hard_drops).toContain('insider_sell_3plus_90d');
  });

  test('large single disposal > 3% fires hard drop even with low count', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 0,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 1,
        max_single_disposal_pct: 4.5,
      },
    }));
    expect(r.hard_drops).toContain('large_single_disposal_over_3pct');
  });

  test('PE < 0 without turnaround fires hard drop', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: {
        pe: -5,
        pb: 1,
        roe_pct: -3,
        revenue_yoy_pct: 5,
        net_profit_yoy_pct: -10,
      },
      turnaround_flag: false,
    }));
    expect(r.hard_drops).toContain('pe_negative_no_turnaround');
  });

  test('PE < 0 WITH turnaround flag is exempt', () => {
    const r = evaluateGate(makeCandidate({
      signals: ['扭亏为盈'],
      fundamentals: {
        pe: -5,
        pb: 1,
        roe_pct: -3,
        revenue_yoy_pct: 5,
        net_profit_yoy_pct: 50,
      },
      turnaround_flag: true,
    }));
    expect(r.hard_drops).not.toContain('pe_negative_no_turnaround');
  });

  test('STRONG_DISTRIBUTION fires hard drop in default case', () => {
    const r = evaluateGate(makeCandidate({
      microstructure: {
        current_price: 100,
        prev_close: 99,
        book_signal: 'STRONG_DISTRIBUTION',
        rsi_14: 50,
        w52_pct: 50,
        volume_ratio_20: 1,
      },
    }));
    expect(r.hard_drops).toContain('book_strong_distribution');
  });

  test('STRONG_DISTRIBUTION exempt for fresh turnaround with minimal price reaction', () => {
    const r = evaluateGate(makeCandidate({
      signals: ['扭亏为盈'],
      turnaround_flag: true,
      most_recent_filing_date: dayString(2),
      price_change_since_filing_pct: 2,
      microstructure: {
        current_price: 100,
        prev_close: 99,
        book_signal: 'STRONG_DISTRIBUTION',
        rsi_14: 50,
        w52_pct: 50,
        volume_ratio_20: 1,
      },
    }));
    expect(r.hard_drops).not.toContain('book_strong_distribution');
    expect(r.soft_flags).toContain('distribution_watch');
  });

  test('STRONG_DISTRIBUTION turnaround exception fails when filing > 3 days old', () => {
    const r = evaluateGate(makeCandidate({
      signals: ['扭亏为盈'],
      turnaround_flag: true,
      most_recent_filing_date: dayString(5),
      price_change_since_filing_pct: 2,
      microstructure: {
        current_price: 100,
        prev_close: 99,
        book_signal: 'STRONG_DISTRIBUTION',
        rsi_14: 50,
        w52_pct: 50,
        volume_ratio_20: 1,
      },
    }));
    expect(r.hard_drops).toContain('book_strong_distribution');
  });

  test('STRONG_DISTRIBUTION turnaround exception fails when price already moved >5%', () => {
    const r = evaluateGate(makeCandidate({
      signals: ['扭亏为盈'],
      turnaround_flag: true,
      most_recent_filing_date: dayString(2),
      price_change_since_filing_pct: 8,
      microstructure: {
        current_price: 100,
        prev_close: 99,
        book_signal: 'STRONG_DISTRIBUTION',
        rsi_14: 50,
        w52_pct: 50,
        volume_ratio_20: 1,
      },
    }));
    expect(r.hard_drops).toContain('book_strong_distribution');
  });

  test('FULLY_PRICED timing fires hard drop', () => {
    const r = evaluateGate(makeCandidate({ timing_verdict: 'FULLY_PRICED' }));
    expect(r.hard_drops).toContain('timing_fully_priced_or_stale');
  });

  test('STALE timing fires hard drop', () => {
    const r = evaluateGate(makeCandidate({ timing_verdict: 'STALE' }));
    expect(r.hard_drops).toContain('timing_fully_priced_or_stale');
  });

  test('SEVERE sentiment fires hard drop', () => {
    const r = evaluateGate(makeCandidate({
      sentiment: { severity: 'SEVERE', summary: '立案调查' },
    }));
    expect(r.hard_drops).toContain('sentiment_severe');
  });
});

// ---------------------------------------------------------------------------
// Soft flags
// ---------------------------------------------------------------------------

describe('evaluateGate — soft flags', () => {
  test('unlock 2-5% range fires unlock_caution', () => {
    const r = evaluateGate(makeCandidate({
      risk_signals: {
        unlock_45d_pct: 3.5,
        unlock_hard_exclude: false,
        new_pledge_count_180d: 0,
        insider_sell_count_90d: 0,
        max_single_disposal_pct: 0,
      },
    }));
    expect(r.soft_flags).toContain('unlock_caution');
    expect(r.mechanical_verdict).toBe('OPEN');
  });

  test('PE in 60-80 range fires pe_stretched', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 70, pb: 5, roe_pct: 10, revenue_yoy_pct: 30, net_profit_yoy_pct: 20 },
    }));
    expect(r.soft_flags).toContain('pe_stretched');
  });

  test('PE 59 is NOT pe_stretched (boundary)', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 59, pb: 5, roe_pct: 10, revenue_yoy_pct: 30, net_profit_yoy_pct: 20 },
    }));
    expect(r.soft_flags).not.toContain('pe_stretched');
  });

  test('RSI > 70 fires rsi_extended', () => {
    const r = evaluateGate(makeCandidate({
      microstructure: {
        current_price: 100, prev_close: 99,
        book_signal: 'BUY_PRESSURE',
        rsi_14: 75, w52_pct: 80, volume_ratio_20: 1,
      },
    }));
    expect(r.soft_flags).toContain('rsi_extended');
  });

  test('PARTIALLY_PRICED timing fires partially_priced', () => {
    const r = evaluateGate(makeCandidate({ timing_verdict: 'PARTIALLY_PRICED' }));
    expect(r.soft_flags).toContain('partially_priced');
  });

  test('Negative ROE with turnaround flag fires roe_negative_turnaround', () => {
    const r = evaluateGate(makeCandidate({
      signals: ['扭亏为盈'],
      turnaround_flag: true,
      fundamentals: { pe: -5, pb: 1, roe_pct: -8, revenue_yoy_pct: 50, net_profit_yoy_pct: 100 },
    }));
    expect(r.soft_flags).toContain('roe_negative_turnaround');
  });

  test('All financials null fires financials_missing', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: null, pb: null, roe_pct: null, revenue_yoy_pct: null, net_profit_yoy_pct: null },
    }));
    expect(r.soft_flags).toContain('financials_missing');
  });

  test('MODERATE sentiment fires negative_sentiment_noted', () => {
    const r = evaluateGate(makeCandidate({
      sentiment: { severity: 'MODERATE', summary: '监管函' },
    }));
    expect(r.soft_flags).toContain('negative_sentiment_noted');
  });

  test('PEG > 2.0 fires peg_stretched', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 30, pb: 3, roe_pct: 10, revenue_yoy_pct: 10, net_profit_yoy_pct: 8 },
    }));
    expect(r.soft_flags).toContain('peg_stretched');
    expect(r.peg).toBe(3);
  });

  test('PEG not computed when revenue YoY is zero or negative', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 30, pb: 3, roe_pct: 10, revenue_yoy_pct: -5, net_profit_yoy_pct: -10 },
    }));
    expect(r.peg).toBeNull();
  });

  test('Revenue < -15 AND profit < -25 fires fundamental_deterioration', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 25, pb: 2, roe_pct: 5, revenue_yoy_pct: -20, net_profit_yoy_pct: -30 },
    }));
    expect(r.soft_flags).toContain('fundamental_deterioration');
  });

  test('Revenue -10 (above threshold) does NOT fire fundamental_deterioration', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 25, pb: 2, roe_pct: 5, revenue_yoy_pct: -10, net_profit_yoy_pct: -30 },
    }));
    expect(r.soft_flags).not.toContain('fundamental_deterioration');
  });

  test('policy HEADWIND fires policy_headwind and demotes conviction', () => {
    const r = evaluateGate(makeCandidate({
      scanner_conviction: 'HIGH',
      policy: { tag: 'HEADWIND', title: '光伏行业整顿' },
    }));
    expect(r.soft_flags).toContain('policy_headwind');
    expect(r.conviction_modifier).toBe(-1);
    expect(r.effective_conviction).toBe('MEDIUM');
  });

  test('policy TAILWIND fires policy_tailwind and promotes conviction', () => {
    const r = evaluateGate(makeCandidate({
      scanner_conviction: 'MEDIUM',
      policy: { tag: 'TAILWIND', title: '人工智能产业支持' },
    }));
    expect(r.soft_flags).toContain('policy_tailwind');
    expect(r.conviction_modifier).toBe(1);
    expect(r.effective_conviction).toBe('HIGH');
  });

  test('conviction modifier clamps at HIGH (cannot promote past)', () => {
    const r = evaluateGate(makeCandidate({
      scanner_conviction: 'HIGH',
      policy: { tag: 'TAILWIND', title: '...' },
    }));
    expect(r.effective_conviction).toBe('HIGH');
  });

  test('conviction modifier clamps at LOW (cannot demote past)', () => {
    const r = evaluateGate(makeCandidate({
      scanner_conviction: 'LOW',
      policy: { tag: 'HEADWIND', title: '...' },
      fundamentals: { pe: 25, pb: 2, roe_pct: 5, revenue_yoy_pct: -20, net_profit_yoy_pct: -30 },
    }));
    expect(r.effective_conviction).toBe('LOW');
  });
});

// ---------------------------------------------------------------------------
// rationale_inputs
// ---------------------------------------------------------------------------

describe('evaluateGate — rationale_inputs', () => {
  test('rationale_inputs surface key fields for LLM holistic reasoning', () => {
    const r = evaluateGate(makeCandidate({
      fundamentals: { pe: 30, pb: 5, roe_pct: 15, revenue_yoy_pct: 25, net_profit_yoy_pct: 30 },
    }));
    expect(r.rationale_inputs).toMatchObject({
      pe: 30,
      pb: 5,
      roe_pct: 15,
      revenue_yoy_pct: 25,
      peg: 30 / 25,
      book_signal: 'BUY_PRESSURE',
    });
  });
});
