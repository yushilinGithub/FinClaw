import { describe, expect, it } from 'bun:test';
import { applyAllocationFloorsTool } from './allocation-floors.js';

const BASE_PORTFOLIO = { available_cash: 30000, total_capital: 100000 };

async function run(
  proposed: Parameters<typeof applyAllocationFloorsTool.func>[0]['proposed_allocations'],
  overrides: Record<string, unknown> = {},
) {
  const result = await applyAllocationFloorsTool.func(
    { proposed_allocations: proposed, ...BASE_PORTFOLIO, ...overrides },
    undefined, undefined
  );
  return JSON.parse(result as string).data;
}

describe('apply_allocation_floors', () => {
  it('rounds shares down to nearest 100-lot', async () => {
    const r = await run([{ ticker: '600519', company: '茅台', shares: 150, current_price: 100 }]);
    expect(r.validated_allocations[0].shares).toBe(100);
    expect(r.validated_allocations[0].cny_amount).toBe(10000);
  });

  it('passes through allocation_rationale unchanged', async () => {
    const r = await run([
      { ticker: '600519', company: '茅台', shares: 200, current_price: 100, allocation_rationale: 'strong thesis' },
    ]);
    expect(r.validated_allocations[0].allocation_rationale).toBe('strong thesis');
  });

  it('respects skipped candidates (shares=0)', async () => {
    const r = await run([
      { ticker: '600519', company: '茅台', shares: 0, current_price: 100, skipped_reason: 'sector cap' },
    ]);
    expect(r.validated_allocations[0].shares).toBe(0);
    expect(r.validated_allocations[0].cny_amount).toBe(0);
    expect(r.validated_allocations[0].skipped_reason).toBe('sector cap');
    expect(r.summary.candidates_funded).toBe(0);
    expect(r.summary.candidates_skipped).toBe(1);
  });

  it('trims individual position at default 50% of total_capital', async () => {
    // 700 shares × 100 = ¥70,000 — exceeds 50% of ¥100,000 (¥50,000)
    const r = await run(
      [{ ticker: '600519', company: '茅台', shares: 700, current_price: 100 }],
      { available_cash: 100000, total_capital: 100000 },
    );
    expect(r.validated_allocations[0].shares).toBeLessThanOrEqual(500);
    expect(r.validated_allocations[0].cny_amount).toBeLessThanOrEqual(50000);
    expect(r.validated_allocations[0].floor_adjustment).toContain('50% position cap');
    expect(r.catastrophe_cap_pct_used).toBe(50);
  });

  it('respects custom catastrophe_position_cap_pct from risk_limits', async () => {
    // cap set to 40% → ¥40,000 max on ¥100,000 capital
    const r = await run(
      [{ ticker: '600519', company: '茅台', shares: 600, current_price: 100 }],
      {
        available_cash: 100000, total_capital: 100000,
        risk_limits: { catastrophe_position_cap_pct: 40 },
      },
    );
    expect(r.validated_allocations[0].shares).toBeLessThanOrEqual(400);
    expect(r.validated_allocations[0].cny_amount).toBeLessThanOrEqual(40000);
    expect(r.validated_allocations[0].floor_adjustment).toContain('40% position cap');
    expect(r.catastrophe_cap_pct_used).toBe(40);
  });

  it('does not trim when position is under cap', async () => {
    const r = await run(
      [{ ticker: '600519', company: '茅台', shares: 400, current_price: 100 }],
      { available_cash: 100000, total_capital: 100000 },
    );
    expect(r.validated_allocations[0].shares).toBe(400);
  });

  it('scales all allocations proportionally when total exceeds cash', async () => {
    // Two allocations each requesting ¥20,000 = ¥40,000 total, but only ¥30,000 available
    const r = await run([
      { ticker: '600519', company: '茅台', shares: 200, current_price: 100 },
      { ticker: '000858', company: '五粮液', shares: 200, current_price: 100 },
    ]);
    const totalDeployed = r.summary.total_deployed_cny;
    expect(totalDeployed).toBeLessThanOrEqual(30000);
    expect(r.summary.scaled_down).toBe(true);
  });

  it('does not scale when total is within cash', async () => {
    const r = await run([
      { ticker: '600519', company: '茅台', shares: 100, current_price: 100 },
      { ticker: '000858', company: '五粮液', shares: 100, current_price: 100 },
    ]);
    expect(r.summary.scaled_down).toBe(false);
    expect(r.summary.total_deployed_cny).toBe(20000);
    expect(r.summary.remaining_cash_cny).toBe(10000);
  });

  it('computes pct_of_portfolio correctly', async () => {
    const r = await run(
      [{ ticker: '600519', company: '茅台', shares: 100, current_price: 100 }],
      { available_cash: 50000, total_capital: 100000 },
    );
    expect(r.validated_allocations[0].pct_of_portfolio).toBe(10);
  });

  it('handles empty candidates list gracefully', async () => {
    const r = await run([]);
    expect(r.summary.candidates_funded).toBe(0);
    expect(r.summary.total_deployed_cny).toBe(0);
    expect(r.summary.scaled_down).toBe(false);
  });

  it('scale-down preserves 100-lot rounding', async () => {
    // Requesting ¥40,000 but only ¥15,000 available → scaled to ~37.5% of original
    const r = await run(
      [{ ticker: '600519', company: '茅台', shares: 400, current_price: 100 }],
      { available_cash: 15000, total_capital: 100000 },
    );
    const shares = r.validated_allocations[0].shares;
    expect(shares % 100).toBe(0);
    expect(shares * 100).toBeLessThanOrEqual(15000);
  });
});
