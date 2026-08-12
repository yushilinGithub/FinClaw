/**
 * A-share transaction cost calculator.
 *
 * Models the standard retail cost structure for Chinese A-share trading:
 *   - Commission (佣金): 0.015% with ¥5 minimum, both buy and sell
 *   - Stamp duty (印花税): 0.05%, sell only
 *   - Transfer fee (过户费, Shanghai only): 0.001% — small, included for SH codes
 *
 * Round-trip cost on a typical position is ~0.015%, dominated by stamp duty.
 *
 * Also validates A-share lot constraints:
 *   - Minimum 100 shares per lot
 *   - Buy: actual shares = floor(budget / price / 100) × 100
 *   - Sell: must sell whole shares (any amount allowed when reducing position)
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const COMMISSION_RATE = 0.00015;     // 0.015%
const COMMISSION_MIN = 5;             // ¥5 minimum
const STAMP_DUTY_RATE = 0.0005;       // 0.05% — sell only
const TRANSFER_FEE_RATE = 0.00001;    // 0.001% — Shanghai only

function isShanghai(code: string): boolean {
  // 6xx and 5xx are Shanghai; 0xx and 3xx are Shenzhen
  return code.startsWith('6') || code.startsWith('5');
}

export const CALC_TRADE_COST_DESCRIPTION = `
Calculate A-share transaction cost and validate lot constraints for a buy or sell.

## When to Use
- Before any buy: get the exact net cost including commission, see how many lots are
  affordable given available cash
- Before any sell: get the exact net proceeds after stamp duty and commission
- When sizing positions, to check if a candidate's single lot fits the budget

## Inputs
- action: "buy" or "sell"
- code: 6-digit stock code (used to detect Shanghai for transfer fee)
- shares: target share count (will be validated against 100-share lot rule for buys)
- price: price per share in CNY
- available_cash (optional, buy only): if provided, computes affordable_lots

## Returns
- gross_amount: shares × price
- commission: max(gross × 0.015%, ¥5)
- stamp_duty: gross × 0.05% (sell only, else 0)
- transfer_fee: gross × 0.001% (Shanghai only, else 0)
- net_amount: BUY → gross + costs (what leaves cash); SELL → gross − costs (what arrives in cash)
- total_cost: sum of commission + stamp_duty + transfer_fee
- cost_pct: total_cost / gross × 100
- lot_valid: shares is a multiple of 100 (always required for A-shares)
- affordable_lots: floor(available_cash / (price × 100 × (1 + commission_rate))) — buy only
- max_affordable_shares: affordable_lots × 100
`.trim();

export const calcTradeCostTool = new DynamicStructuredTool({
  name: 'calc_trade_cost',
  description: 'Calculate A-share transaction cost (commission + stamp duty) and validate 100-lot rule.',
  schema: z.object({
    action: z.enum(['buy', 'sell']).describe('Direction of the trade'),
    code: z.string().describe('6-digit A-share code, e.g. "600519" or "000858"'),
    shares: z.number().describe('Target share count'),
    price: z.number().describe('Price per share in CNY'),
    available_cash: z.number().optional().describe('Buy only: available cash to compute affordable_lots'),
  }),
  func: async ({ action, code, shares, price, available_cash }) => {
    const gross = shares * price;
    const commissionRaw = gross * COMMISSION_RATE;
    const commission = Math.max(commissionRaw, COMMISSION_MIN);
    const stamp_duty = action === 'sell' ? gross * STAMP_DUTY_RATE : 0;
    const transfer_fee = isShanghai(code) ? gross * TRANSFER_FEE_RATE : 0;
    const total_cost = commission + stamp_duty + transfer_fee;
    const net_amount = action === 'buy' ? gross + total_cost : gross - total_cost;

    const lot_valid = shares > 0 && shares % 100 === 0;
    const lot_warning = lot_valid ? null : `shares=${shares} is not a multiple of 100 — A-share buys require 100-share lots`;

    let affordable_lots: number | null = null;
    let max_affordable_shares: number | null = null;
    if (action === 'buy' && available_cash !== undefined && price > 0) {
      // 1 lot cost ≈ 100 × price × (1 + commission_rate), but apply ¥5 floor only if it bites
      const oneLotGross = 100 * price;
      const oneLotCommission = Math.max(oneLotGross * COMMISSION_RATE, COMMISSION_MIN);
      const oneLotTransferFee = isShanghai(code) ? oneLotGross * TRANSFER_FEE_RATE : 0;
      const oneLotTotal = oneLotGross + oneLotCommission + oneLotTransferFee;
      affordable_lots = Math.floor(available_cash / oneLotTotal);
      max_affordable_shares = affordable_lots * 100;
    }

    const round = (n: number) => Math.round(n * 100) / 100;

    return formatToolResult({
      action,
      code,
      shares,
      price,
      market: isShanghai(code) ? 'SH' : 'SZ',
      gross_amount: round(gross),
      commission: round(commission),
      stamp_duty: round(stamp_duty),
      transfer_fee: round(transfer_fee),
      total_cost: round(total_cost),
      net_amount: round(net_amount),
      cost_pct: gross > 0 ? Math.round((total_cost / gross) * 100000) / 1000 : 0,
      lot_valid,
      lot_warning,
      affordable_lots,
      max_affordable_shares,
      net_amount_explained: action === 'buy'
        ? 'BUY: net_amount = what leaves your cash (gross + costs)'
        : 'SELL: net_amount = what arrives in your cash (gross − costs)',
    });
  },
});
