import { describe, expect, it } from 'bun:test';
import { computeStopFloor, computeTrailingStopTool, type StopTier } from './trailing-stop.js';

// ── computeStopFloor unit tests ────────────────────────────────────────────────
// These lock the tier table logic. Any change to the tier boundaries
// requires updating bridge.py mirror and these tests simultaneously.

const AVG_COST    = 100;  // ¥100 baseline
const CURR_STOP   = 90;   // existing stop (below all floors we'll compute)

function priceAt(pnlPct: number): number {
  return AVG_COST * (1 + pnlPct / 100);
}

describe('computeStopFloor — tier boundaries', () => {
  const cases: [number, StopTier, (p: number) => number][] = [
    // [pnl_pct, expected_tier, expected_floor_fn]
    [9,   'noop',           () => 0],
    [9.99,'noop',           () => 0],
    [10,  'lock_entry',     () => AVG_COST * 1.02],
    [14.99,'lock_entry',    () => AVG_COST * 1.02],
    [15,  'lock_breakeven', () => AVG_COST],
    [24.99,'lock_breakeven',() => AVG_COST],
    [25,  'trail_8',        (p) => p * 0.92],
    [39.99,'trail_8',       (p) => p * 0.92],
    [40,  'trail_10',       (p) => p * 0.90],
    [50,  'trail_10',       (p) => p * 0.90],
    [100, 'trail_10',       (p) => p * 0.90],
  ];

  for (const [pnlPct, expectedTier, floorFn] of cases) {
    it(`pnl ${pnlPct}% → tier "${expectedTier}"`, () => {
      const price = priceAt(pnlPct);
      const { floor, tier } = computeStopFloor(pnlPct, AVG_COST, price);
      expect(tier).toBe(expectedTier);
      const expectedFloor = floorFn(price);
      expect(Math.abs(floor - expectedFloor)).toBeLessThan(0.001);
    });
  }
});

// ── computeTrailingStopTool integration tests ──────────────────────────────────

async function run(
  positions: Array<{ code: string; name?: string; avg_cost: number; current_stop_loss: number }>,
  prices: Record<string, number>,
) {
  const raw = await computeTrailingStopTool.func({ positions, prices }, undefined, undefined);
  return JSON.parse(raw as string).data as {
    results: Array<{
      code: string; tier: StopTier; pnl_pct: number;
      old_stop: number; new_stop_floor: number; new_stop: number; action: 'raise' | 'noop';
    }>;
    summary: { raised_count: number; noop_count: number; missing_prices: string[] };
  };
}

describe('computeTrailingStopTool', () => {
  it('returns noop for position below 10% gain', async () => {
    const r = await run(
      [{ code: '600519', avg_cost: 100, current_stop_loss: 90 }],
      { '600519': 109 }, // +9%
    );
    expect(r.results[0].tier).toBe('noop');
    expect(r.results[0].action).toBe('noop');
    expect(r.results[0].new_stop).toBe(90); // unchanged
    expect(r.summary.raised_count).toBe(0);
  });

  it('raises stop to lock_entry floor when pnl crosses 10%', async () => {
    const r = await run(
      [{ code: '600519', avg_cost: 100, current_stop_loss: 90 }],
      { '600519': 115 }, // +15% → lock_breakeven tier
    );
    expect(r.results[0].tier).toBe('lock_breakeven');
    expect(r.results[0].new_stop).toBe(100); // avg_cost
    expect(r.results[0].action).toBe('raise');
    expect(r.summary.raised_count).toBe(1);
  });

  it('respects ratchet invariant — never lowers stop', async () => {
    // Current stop is 102 (already locked above avg_cost), pnl at 12% → floor is avg_cost * 1.02 = 102
    const r = await run(
      [{ code: '600519', avg_cost: 100, current_stop_loss: 102 }],
      { '600519': 112 }, // +12% → lock_entry, floor = 102
    );
    expect(r.results[0].new_stop).toBe(102); // no change — floor == current
    expect(r.results[0].action).toBe('noop');
  });

  it('trail_8 floor trails current price', async () => {
    const price = 130; // +30% on cost of 100
    const r = await run(
      [{ code: '600519', avg_cost: 100, current_stop_loss: 90 }],
      { '600519': price },
    );
    expect(r.results[0].tier).toBe('trail_8');
    expect(r.results[0].new_stop).toBeCloseTo(price * 0.92, 1);
    expect(r.results[0].action).toBe('raise');
  });

  it('trail_10 applies at pnl >= 40%', async () => {
    const price = 150; // +50%
    const r = await run(
      [{ code: '600519', avg_cost: 100, current_stop_loss: 90 }],
      { '600519': price },
    );
    expect(r.results[0].tier).toBe('trail_10');
    expect(r.results[0].new_stop).toBeCloseTo(price * 0.90, 1);
    expect(r.results[0].action).toBe('raise');
  });

  it('handles missing prices gracefully', async () => {
    const r = await run(
      [
        { code: '600519', avg_cost: 100, current_stop_loss: 90 },
        { code: '000858', avg_cost: 50,  current_stop_loss: 45 },
      ],
      { '600519': 115 }, // 000858 price missing
    );
    expect(r.results).toHaveLength(1);
    expect(r.summary.missing_prices).toContain('000858');
  });

  it('handles empty positions list', async () => {
    const r = await run([], {});
    expect(r.results).toHaveLength(0);
    expect(r.summary.raised_count).toBe(0);
  });

  it('processes multiple positions in one call', async () => {
    const r = await run(
      [
        { code: '600519', avg_cost: 100, current_stop_loss: 90  }, // +9%  → noop
        { code: '000858', avg_cost: 50,  current_stop_loss: 45  }, // +30% → trail_8 → raise
        { code: '300750', avg_cost: 200, current_stop_loss: 185 }, // +50% → trail_10 → raise
      ],
      { '600519': 109, '000858': 65, '300750': 300 },
    );
    expect(r.results).toHaveLength(3);
    expect(r.summary.raised_count).toBe(2);
    expect(r.summary.noop_count).toBe(1);
    const [a, b, c] = r.results;
    expect(a.action).toBe('noop');
    expect(b.tier).toBe('trail_8');
    expect(c.tier).toBe('trail_10');
  });

  it('new_stop rounds to 2 decimal places', async () => {
    // avg_cost = 33.33, pnl +30% → price = 43.329, floor = 43.329 * 0.92 = 39.8627
    const r = await run(
      [{ code: '600519', avg_cost: 33.33, current_stop_loss: 28 }],
      { '600519': 43.33 },
    );
    const stop = r.results[0].new_stop;
    // Should have at most 2 decimal places
    expect(Number(stop.toFixed(2))).toBe(stop);
  });
});
