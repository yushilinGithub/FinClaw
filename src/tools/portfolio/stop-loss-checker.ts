/**
 * Stop-loss monitor — compares current prices against stop_loss field on each
 * position and classifies as triggered / near_stop / safe.
 *
 * Pure calculation. Agent fetches prices via get_sina_stock_info or xtquant_live
 * and passes them in. The XtQuant bridge calls this same logic in Python during
 * its background market-watch loop for automatic stop-loss execution.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const PORTFOLIO_FILE = join(process.cwd(), '.finclaw', 'portfolio.json');

const NEAR_STOP_THRESHOLD_PCT = 3; // within 3% of stop = near_stop

export const CHECK_STOP_LOSS_DESCRIPTION = `
Check stop-loss status for all current positions against current prices.

## When to Use
- Morning health check (before any new buys, always check existing exits first)
- After any sharp intraday move on a held name
- During market watch — XtQuant bridge calls equivalent logic automatically

## Inputs
- prices: object mapping stock code → current price in CNY

## Returns
- triggered: positions where current_price ≤ stop_loss → MUST sell immediately
- near_stop: positions within 3% of stop_loss → monitor closely
- safe: positions comfortably above stop
- target_hit: positions where current_price ≥ target → consider taking profit

## Action Required
- For each position in "triggered": after T+1 check passes, execute sell at LATEST_PRICE
- For each position in "near_stop": consider tightening stop or reducing size
- For each position in "target_hit": evaluate whether to ride the trend or take profit
`.trim();

interface Position {
  code: string;
  name: string;
  shares: number;
  avg_cost: number;
  purchase_date: string;
  stop_loss: number;
  target?: number;
}

interface Portfolio {
  positions: Position[];
}

async function readPositions(): Promise<Position[]> {
  try {
    const raw = await readFile(PORTFOLIO_FILE, 'utf-8');
    const p = JSON.parse(raw) as Portfolio;
    return p.positions ?? [];
  } catch {
    return [];
  }
}

export const checkStopLossTool = new DynamicStructuredTool({
  name: 'check_stop_loss',
  description: 'Classify positions as stop-triggered / near-stop / safe / target-hit using current prices.',
  schema: z.object({
    prices: z.record(z.string(), z.number()).describe(
      'Map of stock code → current price in CNY. e.g. {"600519": 1685.50}'
    ),
  }),
  func: async ({ prices }) => {
    const positions = await readPositions();
    if (positions.length === 0) {
      return formatToolResult({
        triggered: [],
        near_stop: [],
        safe: [],
        target_hit: [],
        message: 'No positions held — nothing to monitor.',
      });
    }

    const triggered: any[] = [];
    const near_stop: any[] = [];
    const safe: any[] = [];
    const target_hit: any[] = [];
    const missing: string[] = [];

    for (const pos of positions) {
      const price = prices[pos.code];
      if (price === undefined) {
        missing.push(pos.code);
        continue;
      }

      const distFromStopPct = ((price - pos.stop_loss) / pos.stop_loss) * 100;
      const distFromAvgPct = ((price - pos.avg_cost) / pos.avg_cost) * 100;

      const base = {
        code: pos.code,
        name: pos.name,
        shares: pos.shares,
        avg_cost: pos.avg_cost,
        current_price: price,
        stop_loss: pos.stop_loss,
        distance_to_stop_pct: Math.round(distFromStopPct * 100) / 100,
        unrealized_pnl_pct: Math.round(distFromAvgPct * 100) / 100,
      };

      // Target check (independent — a position can be both at target AND safe)
      if (pos.target && price >= pos.target) {
        target_hit.push({
          ...base,
          target: pos.target,
          gain_above_target_pct: Math.round(((price - pos.target) / pos.target) * 10000) / 100,
        });
      }

      // Stop classification
      if (price <= pos.stop_loss) {
        triggered.push({
          ...base,
          loss_amount_cny: Math.round((pos.avg_cost - price) * pos.shares * 100) / 100,
          action: 'SELL_IMMEDIATELY',
          notes: `Current ¥${price} ≤ stop ¥${pos.stop_loss}. Check T+1 before placing sell.`,
        });
      } else if (distFromStopPct <= NEAR_STOP_THRESHOLD_PCT) {
        near_stop.push({
          ...base,
          action: 'MONITOR_CLOSELY',
          notes: `Within ${NEAR_STOP_THRESHOLD_PCT}% of stop — set price alert at ¥${pos.stop_loss}.`,
        });
      } else {
        safe.push(base);
      }
    }

    return formatToolResult({
      checked_at: new Date().toISOString(),
      summary: {
        total_positions: positions.length,
        triggered_count: triggered.length,
        near_stop_count: near_stop.length,
        target_hit_count: target_hit.length,
        safe_count: safe.length,
        missing_prices_count: missing.length,
      },
      triggered,
      near_stop,
      target_hit,
      safe,
      missing_prices: missing,
      action_required: triggered.length > 0 || target_hit.length > 0,
    });
  },
});
