/**
 * Position sizing calculator for A-share retail accounts.
 *
 * Computes recommended share count and CNY allocation for a candidate position
 * given portfolio state, market regime, and signal conviction.
 *
 * Rules:
 *   - Regime drives how much of total_capital to keep invested
 *   - Conviction (HIGH/MEDIUM) scales the per-position allocation
 *   - Shares are rounded DOWN to the nearest 100-share lot (A-share minimum)
 *   - Hard floor: min 8% of total_capital per position (otherwise not worth costs)
 *   - Hard ceiling: max 25% of total_capital per position (concentration limit)
 *   - Result is also capped by available_cash
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

// Regime → target % of total_capital that should be invested
const REGIME_INVEST_PCT: Record<string, number> = {
  bull_trending:    0.85,
  sector_rotation:  0.75,
  range_bound:      0.65,
  bear_declining:   0.45,
  unknown:          0.65,
};

const CONVICTION_MULTIPLIER: Record<string, number> = {
  HIGH:   1.0,
  MEDIUM: 0.7,
  LOW:    0.0,
};

const MAX_POSITION_PCT = 0.25;
const MIN_POSITION_PCT = 0.08;

export const CALC_POSITION_SIZE_DESCRIPTION = `
Calculate the recommended position size for a new A-share buy, given portfolio constraints.

## When to Use
- Before placing any buy order — always size positions with this tool
- When user asks "how much should I buy?" or "how many shares?"
- During portfolio construction to allocate capital across candidates

## Inputs
- total_capital: full account size in CNY (from get_portfolio)
- available_cash: current cash balance (from get_portfolio)
- target_price: current or limit price per share in CNY
- conviction: HIGH | MEDIUM | LOW (from CNINFO scanner / catalyst-checker output)
- regime: bull_trending | sector_rotation | range_bound | bear_declining | unknown
- current_position_count: how many positions are currently open (from get_portfolio)
- target_positions: desired number of positions at full deployment (default 5)

## Returns
- recommended_shares: share count rounded down to nearest 100-lot
- recommended_amount_cny: shares × target_price
- pct_of_portfolio: recommended_amount as % of total_capital
- lot_check: OK | EXCEEDS_CASH | MIN_NOT_MET | LOW_CONVICTION_SKIP
- sizing_notes: human-readable explanation of the calculation

## Notes
- LOW conviction always returns lot_check = LOW_CONVICTION_SKIP (not worth transaction cost)
- If target_price is very high (e.g. ≥500 CNY/share), a single lot may exceed max_position — this is flagged
- Stamp duty + commission round-trip ≈ 0.15% — included in sizing_notes as cost context
`.trim();

export const calcPositionSizeTool = new DynamicStructuredTool({
  name: 'calc_position_size',
  description: 'Calculate recommended share count and CNY allocation for a new A-share position.',
  schema: z.object({
    total_capital: z.number().describe('Full account size in CNY, e.g. 50000'),
    available_cash: z.number().describe('Current cash available to deploy, e.g. 12000'),
    target_price: z.number().describe('Price per share in CNY at which you intend to buy'),
    conviction: z.enum(['HIGH', 'MEDIUM', 'LOW']).describe('Signal conviction tier from CNINFO scanner'),
    regime: z.enum(['bull_trending', 'sector_rotation', 'range_bound', 'bear_declining', 'unknown'])
      .describe('Current market regime from CSI 300 analysis'),
    current_position_count: z.number().describe('Number of positions currently open'),
    target_positions: z.number().default(5).describe('Desired total positions at full deployment (default 5)'),
  }),
  func: async (input) => {
    const {
      total_capital, available_cash, target_price,
      conviction, regime, current_position_count, target_positions,
    } = input;

    // LOW conviction — skip
    if (conviction === 'LOW') {
      return formatToolResult({
        recommended_shares: 0,
        recommended_amount_cny: 0,
        pct_of_portfolio: 0,
        lot_check: 'LOW_CONVICTION_SKIP',
        sizing_notes: 'LOW conviction signals do not justify transaction costs. Wait for MEDIUM or HIGH.',
      });
    }

    const regimePct = REGIME_INVEST_PCT[regime] ?? 0.65;
    const convictionMul = CONVICTION_MULTIPLIER[conviction] ?? 0.7;

    // How much total capital should be invested in this regime
    const targetInvested = total_capital * regimePct;

    // Divide by target positions to get base per-position allocation
    const effectivePositions = Math.max(target_positions, current_position_count + 1);
    const basePerPosition = targetInvested / effectivePositions;

    // Apply conviction multiplier
    let recommendedAmount = basePerPosition * convictionMul;

    // Apply hard floor and ceiling
    const minAmount = total_capital * MIN_POSITION_PCT;
    const maxAmount = total_capital * MAX_POSITION_PCT;
    recommendedAmount = Math.min(Math.max(recommendedAmount, minAmount), maxAmount);

    // Cap by available cash
    const cashCapped = Math.min(recommendedAmount, available_cash);

    // Round down to nearest 100-share lot
    const rawShares = Math.floor(cashCapped / target_price);
    const lotShares = Math.floor(rawShares / 100) * 100;
    const actualAmount = lotShares * target_price;
    const pctOfPortfolio = Math.round((actualAmount / total_capital) * 1000) / 10;

    // Estimated transaction cost (one-way buy: ~0.025% commission + 0.002% = ~0.027%)
    const estimatedCost = Math.round(actualAmount * 0.00027 * 100) / 100;

    let lot_check: string;
    if (lotShares === 0) {
      lot_check = 'MIN_NOT_MET';
    } else if (actualAmount > available_cash) {
      lot_check = 'EXCEEDS_CASH';
    } else {
      lot_check = 'OK';
    }

    const sizingNotes = [
      `Regime: ${regime} → deploy ${Math.round(regimePct * 100)}% of capital`,
      `Conviction: ${conviction} → ${Math.round(convictionMul * 100)}% of base allocation`,
      `Base per-position: ¥${Math.round(basePerPosition).toLocaleString()} (${total_capital.toLocaleString()} × ${Math.round(regimePct * 100)}% ÷ ${effectivePositions} positions)`,
      `After conviction + floor/ceiling: ¥${Math.round(recommendedAmount).toLocaleString()}`,
      `After cash cap: ¥${Math.round(cashCapped).toLocaleString()}`,
      `Rounded to ${lotShares} shares (${lotShares / 100} lots) × ¥${target_price} = ¥${Math.round(actualAmount).toLocaleString()} (${pctOfPortfolio}% of portfolio)`,
      `Estimated buy commission: ¥${estimatedCost} (~0.027%)`,
    ].join('\n');

    return formatToolResult({
      recommended_shares: lotShares,
      recommended_amount_cny: Math.round(actualAmount),
      pct_of_portfolio: pctOfPortfolio,
      lot_check,
      sizing_notes: sizingNotes,
      constraints_applied: {
        regime_invest_pct: Math.round(regimePct * 100),
        conviction_multiplier: convictionMul,
        min_position_cny: Math.round(minAmount),
        max_position_cny: Math.round(maxAmount),
        cash_available: available_cash,
      },
    });
  },
});
