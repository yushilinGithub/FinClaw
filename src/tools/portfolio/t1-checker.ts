/**
 * T+1 settlement rule checker for Chinese A-share market.
 *
 * In China, shares bought on day D cannot be sold until day D+1.
 * This tool checks whether each current position is eligible for sale today.
 *
 * The check is purely date-based (purchase_date < today).
 * It does not account for public holidays (agent should be aware of the
 * Chinese trading calendar when interpreting results).
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

export const CHECK_T1_DESCRIPTION = `
Check T+1 settlement constraints for A-share positions before placing sell orders.

## When to Use
- Before generating a sell order for any position
- During portfolio construction to determine which positions can be sold today
- When user asks "can I sell X today?"

## T+1 Rule
Chinese A-shares bought on day D cannot be sold until day D+1 (next trading day).
Selling on the same day you bought is forbidden (except for stocks already held before today).

## Inputs
Provide one or more positions from get_portfolio output.

## Returns per position
- code: stock code
- purchase_date: date recorded in portfolio
- can_sell_today: true if purchase_date < today's date
- days_held: calendar days since purchase
- earliest_sell_date: purchase_date + 1 day (T+1)

## Notes
- This is a calendar-day check; the agent should verify it's a trading day
- If purchase_date = today → can_sell_today = false (T+1 violation if sold)
- A position bought over the weekend can be sold on Monday
`.trim();

interface T1Result {
  code: string;
  name: string;
  purchase_date: string;
  can_sell_today: boolean;
  days_held: number;
  earliest_sell_date: string;
}

export const checkT1Tool = new DynamicStructuredTool({
  name: 'check_t1',
  description: 'Check T+1 sell eligibility for A-share positions. Returns can_sell_today per position.',
  schema: z.object({
    positions: z.array(z.object({
      code: z.string().describe('Stock code, e.g. "600521"'),
      name: z.string().describe('Stock name'),
      purchase_date: z.string().describe('Purchase date from portfolio, format YYYY-MM-DD'),
    })).describe('List of positions to check — from get_portfolio output'),
  }),
  func: async ({ positions }) => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const today = new Date(todayStr);

    const results: T1Result[] = positions.map(({ code, name, purchase_date }) => {
      const pd = new Date(purchase_date);
      const daysHeld = Math.floor((today.getTime() - pd.getTime()) / (1000 * 60 * 60 * 24));

      // T+1: purchase_date must be strictly before today
      const canSell = daysHeld >= 1;

      // earliest sell date = day after purchase
      const earliest = new Date(pd);
      earliest.setDate(earliest.getDate() + 1);
      const earliestStr = earliest.toISOString().slice(0, 10);

      return {
        code,
        name,
        purchase_date,
        can_sell_today: canSell,
        days_held: daysHeld,
        earliest_sell_date: earliestStr,
      };
    });

    const sellable = results.filter(r => r.can_sell_today);
    const blocked = results.filter(r => !r.can_sell_today);

    return formatToolResult({
      today: todayStr,
      results,
      summary: {
        total_checked: positions.length,
        can_sell_today: sellable.length,
        blocked_by_t1: blocked.length,
        sellable_codes: sellable.map(r => r.code),
        blocked_codes: blocked.map(r => `${r.code} (bought ${r.purchase_date}, sellable from ${r.earliest_sell_date})`),
      },
    });
  },
});
