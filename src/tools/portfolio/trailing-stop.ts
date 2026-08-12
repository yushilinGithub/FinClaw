/**
 * Trailing stop ratchet — canonical tier table for A-share position management.
 *
 * This is the SINGLE source of truth for trailing stop logic.
 * Two other consumers must stay in sync with these tiers:
 *   - src/skills/portfolio-evening/SKILL.md  (calls this tool)
 *   - src/skills/portfolio-morning/SKILL.md  (calls this tool)
 *   - xtquant_bridge/bridge.py               (MIRROR — see comment there)
 *
 * Pure computation — no file I/O, no side effects.
 * Caller is responsible for calling update_portfolio + audit_log on "raise" results.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

// ── Tier table ─────────────────────────────────────────────────────────────────
// pnl_pct boundaries are inclusive on the lower bound, exclusive on the upper.
// e.g. pnl_pct = 10.0 → lock_entry tier (not noop)

export type StopTier =
  | 'noop'           // pnl < 10%  — too early to ratchet, hold original stop
  | 'lock_entry'     // pnl 10–15% — lock 2% above avg_cost (covers round-trip costs)
  | 'lock_breakeven' // pnl 15–25% — lock at avg_cost (zero-loss floor)
  | 'trail_8'        // pnl 25–40% — trail 8% below current price
  | 'trail_10';      // pnl ≥ 40%  — trail 10% below current price (wide for extended runs)

export interface TrailingStopResult {
  code: string;
  name?: string;
  old_stop: number;
  new_stop_floor: number;  // computed floor from tier (before max with current)
  new_stop: number;        // max(old_stop, new_stop_floor) — never decreases
  tier: StopTier;
  pnl_pct: number;
  action: 'raise' | 'noop';
}

/**
 * Compute the trailing stop floor for a single position.
 * Returns 0 when the tier is 'noop' (no floor, hold current stop).
 */
export function computeStopFloor(
  pnlPct: number,
  avgCost: number,
  currentPrice: number,
): { floor: number; tier: StopTier } {
  if (pnlPct < 10) {
    return { floor: 0, tier: 'noop' };
  }
  if (pnlPct < 15) {
    return { floor: avgCost * 1.02, tier: 'lock_entry' };
  }
  if (pnlPct < 25) {
    return { floor: avgCost, tier: 'lock_breakeven' };
  }
  if (pnlPct < 40) {
    return { floor: currentPrice * 0.92, tier: 'trail_8' };
  }
  return { floor: currentPrice * 0.90, tier: 'trail_10' };
}

// ── Tool description ───────────────────────────────────────────────────────────

export const COMPUTE_TRAILING_STOP_DESCRIPTION = `
Compute trailing stop ratchet adjustments for all held positions.

Returns a per-position decision: whether to raise the stop loss and to what level.
Does NOT write to portfolio.json — caller must call update_portfolio + audit_log
for each result where action == "raise".

## Tier table (pnl relative to avg_cost)
- pnl < 10%:       noop            — hold original stop
- pnl 10–15%:      lock_entry      — floor at avg_cost × 1.02 (covers round-trip costs)
- pnl 15–25%:      lock_breakeven  — floor at avg_cost (zero-loss floor)
- pnl 25–40%:      trail_8         — trail 8% below current price
- pnl ≥ 40%:       trail_10        — trail 10% below current price

## Critical invariant
new_stop = max(old_stop, new_stop_floor) — stops only ratchet up, never down.

## When to use
- portfolio-evening Step 3 (trailing stop on HOLD positions, using closing prices)
- portfolio-morning Step 3.5 (trailing stop using morning open prices, catches overnight gaps)

## Returns
Per-position: code, name, old_stop, new_stop_floor, new_stop, tier, pnl_pct, action ("raise"|"noop")
Summary: raised_count, noop_count
`.trim();

// ── Tool ───────────────────────────────────────────────────────────────────────

const PositionInputSchema = z.object({
  code:             z.string().describe('Bare 6-digit stock code'),
  name:             z.string().optional().describe('Stock name (included in output for readability)'),
  avg_cost:         z.number().describe('Average cost per share in CNY'),
  current_stop_loss: z.number().describe('Current stop loss price in CNY'),
});

export const computeTrailingStopTool = new DynamicStructuredTool({
  name: 'compute_trailing_stop',
  description: 'Compute trailing stop ratchet adjustments for held positions. Pure computation — caller applies results.',
  schema: z.object({
    positions: z.array(PositionInputSchema).describe(
      'Positions to evaluate. Obtain from get_portfolio().positions.'
    ),
    prices: z.record(z.string(), z.number()).describe(
      'Map of stock code → current price in CNY. e.g. {"600519": 1685.50}'
    ),
  }),

  func: async ({ positions, prices }) => {
    const results: TrailingStopResult[] = [];
    const missing: string[] = [];

    for (const pos of positions) {
      const currentPrice = prices[pos.code];
      if (currentPrice === undefined) {
        missing.push(pos.code);
        continue;
      }

      const pnlPct = ((currentPrice - pos.avg_cost) / pos.avg_cost) * 100;
      const { floor, tier } = computeStopFloor(pnlPct, pos.avg_cost, currentPrice);

      // Ratchet: new_stop is always ≥ old stop (stops never decrease)
      const newStop = tier === 'noop'
        ? pos.current_stop_loss
        : Math.round(Math.max(pos.current_stop_loss, floor) * 100) / 100;

      results.push({
        code:           pos.code,
        name:           pos.name,
        old_stop:       pos.current_stop_loss,
        new_stop_floor: tier === 'noop' ? pos.current_stop_loss : Math.round(floor * 100) / 100,
        new_stop:       newStop,
        tier,
        pnl_pct:        Math.round(pnlPct * 100) / 100,
        action:         newStop > pos.current_stop_loss ? 'raise' : 'noop',
      });
    }

    const raised = results.filter(r => r.action === 'raise');
    const noops  = results.filter(r => r.action === 'noop');

    return formatToolResult({
      computed_at: new Date().toISOString(),
      results,
      summary: {
        total:        results.length,
        raised_count: raised.length,
        noop_count:   noops.length,
        missing_prices: missing,
      },
      instruction: raised.length > 0
        ? `For each result with action=="raise", call: update_portfolio(operation="update_position", code=..., updates={stop_loss: new_stop}) then audit_log(event="stop_raised", ...)`
        : 'No stops need raising — all positions below ratchet threshold or already at floor.',
    });
  },
});
