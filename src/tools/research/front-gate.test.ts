import { describe, test, expect } from 'bun:test';
import { evaluateFrontGate } from './front-gate.js';

describe('evaluateFrontGate', () => {
  test('clean candidate passes', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '贵州茅台', current_price: 1700, volume_today: 1_000_000, market_cap_yi: 21000 }],
    });
    expect(r[0]?.ok).toBe(true);
    expect(r[0]?.blockers).toEqual([]);
  });

  test('*ST tag blocks (delisting risk)', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '000718', name: '*ST苏宁', current_price: 2.5, volume_today: 100, market_cap_yi: 50 }],
    });
    expect(r[0]?.ok).toBe(false);
    expect(r[0]?.blockers).toContain('star_st_tag');
  });

  test('plain ST tag blocks', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '000004', name: 'ST国华', current_price: 5, volume_today: 100, market_cap_yi: 80 }],
    });
    expect(r[0]?.ok).toBe(false);
    expect(r[0]?.blockers).toContain('st_tag');
  });

  test('zero volume → trading_halted', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '贵州茅台', current_price: 1700, volume_today: 0, market_cap_yi: 21000 }],
    });
    expect(r[0]?.blockers).toContain('trading_halted');
  });

  test('explicit halt flag → trading_halted', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '贵州茅台', current_price: 1700, volume_today: 1000, market_cap_yi: 21000, is_trading_halted: true }],
    });
    expect(r[0]?.blockers).toContain('trading_halted');
  });

  test('null price → price_unavailable', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '贵州茅台', current_price: null, volume_today: 1000, market_cap_yi: 21000 }],
    });
    expect(r[0]?.blockers).toContain('price_unavailable');
  });

  test('below default 30亿 market cap blocks', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '小盘股', current_price: 5, volume_today: 1000, market_cap_yi: 25 }],
    });
    expect(r[0]?.blockers).toContain('below_min_market_cap');
  });

  test('respects custom min_market_cap_yi', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '600519', name: '中盘股', current_price: 5, volume_today: 1000, market_cap_yi: 50 }],
      min_market_cap_yi: 100,
    });
    expect(r[0]?.blockers).toContain('below_min_market_cap');
  });

  test('multiple blockers accumulate', () => {
    const r = evaluateFrontGate({
      candidates: [{ code: '000718', name: '*ST苏宁', current_price: null, volume_today: 0, market_cap_yi: 10 }],
    });
    expect(r[0]?.blockers).toEqual(expect.arrayContaining(['star_st_tag', 'trading_halted', 'price_unavailable', 'below_min_market_cap']));
  });
});
