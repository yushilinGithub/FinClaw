import { describe, expect, it } from 'bun:test';
import { computeAllocationFactsTool } from './allocation-facts.js';

const BASE_PORTFOLIO = {
  total_capital:  100000,
  available_cash: 30000,
  positions: [],
  risk_limits: { max_positions: 5, min_cash_reserve_pct: 10 },
};

const CANDIDATES = [
  { ticker: '600519', company: '茅台',  sector: '白酒', gate: 'approved' as const, conviction: 'High' as const,   current_price: 100 },
  { ticker: '000858', company: '五粮液', sector: '白酒', gate: 'watch'    as const, conviction: 'Medium' as const, current_price:  50 },
  { ticker: '601857', company: '中石油', sector: '能源', gate: 'approved' as const, conviction: 'High' as const,   current_price:  80 },
];

async function run(overrides: Partial<Parameters<typeof computeAllocationFactsTool.func>[0]> = {}) {
  const result = await computeAllocationFactsTool.func(
    { candidates: CANDIDATES, portfolio: BASE_PORTFOLIO, regime: 'range_bound', ...overrides },
    undefined, undefined
  );
  return JSON.parse(result as string).data;
}

describe('compute_allocation_facts', () => {
  it('computes deployable_cash after reserve', async () => {
    const r = await run();
    // cash_reserve = 100000 × 10% = 10000; deployable = 30000 - 10000 = 20000
    expect(r.deployable_cash).toBe(20000);
    expect(r.cash_reserve_held).toBe(10000);
    expect(r.available_cash).toBe(30000);
  });

  it('reports open position slots', async () => {
    const r = await run();
    expect(r.open_slots).toBe(5); // max_positions=5, positions.length=0
  });

  it('reduces open slots for existing positions', async () => {
    const r = await run({
      portfolio: {
        ...BASE_PORTFOLIO,
        positions: [
          { code: '600519', sector: '白酒', shares: 100, avg_cost: 100 },
          { code: '000858', sector: '白酒', shares: 200, avg_cost:  50 },
        ],
      },
    });
    expect(r.open_slots).toBe(3);
  });

  it('computes current sector concentrations', async () => {
    const r = await run({
      portfolio: {
        ...BASE_PORTFOLIO,
        positions: [
          { code: '600519', sector: '白酒', shares: 100, avg_cost: 100, current_price: 100 },
        ],
      },
    });
    // 白酒 = 100×100=10000, total_capital=100000 → 10%
    expect(r.current_sector_concentrations['白酒']).toBe(10);
  });

  it('computes sector headroom correctly', async () => {
    const r = await run({
      portfolio: {
        ...BASE_PORTFOLIO,
        positions: [
          { code: '600519', sector: '白酒', shares: 200, avg_cost: 100, current_price: 100 },
        ],
      },
    });
    // 白酒 already at 20% of 100000; cap=50%; headroom = 30%
    expect(r.max_sector_headroom_pct['白酒']).toBe(30);
  });

  it('reports zero headroom when sector at cap', async () => {
    const r = await run({
      portfolio: {
        ...BASE_PORTFOLIO,
        positions: [
          { code: '600519', sector: '白酒', shares: 500, avg_cost: 100, current_price: 100 },
        ],
      },
    });
    // 白酒 at 50% → headroom = 0
    expect(r.max_sector_headroom_pct['白酒']).toBe(0);
  });

  it('computes per_candidate_max_shares from deployable_cash', async () => {
    const r = await run();
    // deployable_cash=20000; 茅台 @100 → max 200 shares (200 lots)
    const moutai = r.per_candidate_max_shares.find((c: { ticker: string }) => c.ticker === '600519');
    expect(moutai.max_shares).toBe(200);
    expect(moutai.max_cny).toBe(20000);
  });

  it('per_candidate_max_shares rounds to 100-lot', async () => {
    const r = await run();
    // 五粮液 @50; deployable=20000 → 400 shares
    const wuliangye = r.per_candidate_max_shares.find((c: { ticker: string }) => c.ticker === '000858');
    expect(wuliangye.max_shares % 100).toBe(0);
  });

  it('includes regime_invest_pct', async () => {
    const r = await run({ regime: 'bull_trending' });
    expect(r.regime_invest_pct).toBe(85);
  });

  it('handles no existing positions', async () => {
    const r = await run();
    expect(r.current_sector_concentrations).toEqual({});
    expect(r.current_position_count).toBe(0);
  });

  it('never returns negative deployable_cash', async () => {
    // available_cash less than the reserve
    const r = await run({
      portfolio: { ...BASE_PORTFOLIO, available_cash: 5000 },
    });
    expect(r.deployable_cash).toBe(0);
  });
});
