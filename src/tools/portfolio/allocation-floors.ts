/**
 * Apply hard catastrophe-prevention floors to LLM-proposed allocations.
 *
 * The LLM reasons about per-candidate sizing given portfolio context.
 * This tool enforces the mechanical constraints that must hold regardless
 * of the LLM's judgment:
 *
 *   1. Total deployed ≤ available_cash (never overdraw)
 *   2. Each position ≤ risk_limits.catastrophe_position_cap_pct of total_capital
 *      (default 50% — see RiskLimits in portfolio-state.ts)
 *   3. Shares rounded down to nearest 100-lot
 *
 * If (1) is violated, all allocations are scaled down proportionally.
 * If (2) is violated for any individual position, it is trimmed to the cap.
 * Skipped candidates (shares = 0 from LLM) are passed through unchanged.
 *
 * The catastrophe cap is read from risk_limits input — never hardcoded here.
 * The soft target (max_position_pct, default 35%) lives in compute_allocation_facts
 * and is the LLM's sizing guide. This tool enforces the hard ceiling above that.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const DEFAULT_CATASTROPHE_CAP_PCT = 50; // % of total_capital — sourced from RiskLimits

const ProposedAllocationSchema = z.object({
  ticker:               z.string(),
  company:              z.string(),
  shares:               z.number().describe('LLM-proposed share count (will be rounded to 100-lot)'),
  current_price:        z.number().describe('Price per share used for CNY calculation'),
  allocation_rationale: z.string().optional().describe('LLM reasoning for this allocation'),
  skipped_reason:       z.string().nullable().optional().describe('If LLM chose to skip, reason here'),
});

export const APPLY_ALLOCATION_FLOORS_DESCRIPTION = `
Enforce hard catastrophe-prevention caps on LLM-proposed portfolio allocations.

## When to Use
After the LLM has reasoned about per-candidate sizing (using compute_allocation_facts output),
call this tool as the final validation pass before writing the research-desk JSON file.

## What it enforces
1. Total deployed ≤ available_cash — if over, all allocations scale down proportionally
2. Each position ≤ risk_limits.catastrophe_position_cap_pct of total_capital
   (default 50% — distinct from the soft sizing target max_position_pct=35%)
3. All shares rounded down to nearest 100-lot

## What it does NOT change
- The LLM's prioritization and relative sizing decisions
- Skipped candidates (shares = 0)
- The allocation_rationale text

## Returns
- validated_allocations: final per-candidate [ticker, company, shares, cny_amount, pct_of_portfolio, floor_adjustment]
- summary: total_deployed, remaining_cash, scaled_down (boolean), adjustments_made[]
`.trim();

export const applyAllocationFloorsTool = new DynamicStructuredTool({
  name: 'apply_allocation_floors',
  description: 'Validate LLM-proposed allocations: enforce cash cap, catastrophe position cap, 100-lot rounding.',
  schema: z.object({
    proposed_allocations: z.array(ProposedAllocationSchema)
      .describe('LLM-proposed allocations, one entry per candidate'),
    available_cash:  z.number().describe('Current available cash in CNY (from get_portfolio)'),
    total_capital:   z.number().describe('Total account size in CNY (from get_portfolio)'),
    risk_limits: z.object({
      catastrophe_position_cap_pct: z.number().optional()
        .describe('Hard single-position ceiling as % of total_capital. From portfolio.json risk_limits. Default 50.'),
    }).optional().describe('Pass risk_limits from get_portfolio. Used to read catastrophe_position_cap_pct.'),
  }),

  func: async ({ proposed_allocations, available_cash, total_capital, risk_limits }) => {
    const capPct       = (risk_limits?.catastrophe_position_cap_pct ?? DEFAULT_CATASTROPHE_CAP_PCT) / 100;
    const maxPerPosition = total_capital * capPct;
    const capPctLabel  = Math.round(capPct * 100);
    const adjustments: string[] = [];

    // Step 1: round to 100-lot + apply per-position catastrophe cap
    let validated = proposed_allocations.map(alloc => {
      if (!alloc.shares || alloc.shares <= 0) {
        return { ...alloc, shares: 0, cny_amount: 0, floor_adjustment: null };
      }

      const lotShares   = Math.floor(alloc.shares / 100) * 100;
      const cappedCny   = Math.min(lotShares * alloc.current_price, maxPerPosition);
      const cappedShares = Math.floor(Math.floor(cappedCny / alloc.current_price) / 100) * 100;

      let adjustment: string | null = null;
      if (cappedShares < lotShares) {
        adjustment = `trimmed from ${lotShares} to ${cappedShares} shares — ${capPctLabel}% position cap (¥${Math.round(maxPerPosition).toLocaleString()})`;
        adjustments.push(`${alloc.ticker}: ${adjustment}`);
      } else if (lotShares !== alloc.shares) {
        adjustment = `rounded from ${alloc.shares} to ${lotShares} shares (100-lot)`;
      }

      return {
        ...alloc,
        shares:     cappedShares,
        cny_amount: Math.round(cappedShares * alloc.current_price),
        floor_adjustment: adjustment,
      };
    });

    // Step 2: check if total exceeds available_cash → proportional scale-down
    const totalRequested = validated.reduce((s, a) => s + (a.cny_amount ?? 0), 0);
    let scaledDown = false;

    if (totalRequested > available_cash && totalRequested > 0) {
      scaledDown = true;
      const scaleFactor = available_cash / totalRequested;
      adjustments.push(
        `Total requested ¥${Math.round(totalRequested).toLocaleString()} > cash ¥${Math.round(available_cash).toLocaleString()} — scaled all by ${Math.round(scaleFactor * 100)}%`
      );
      validated = validated.map(alloc => {
        if (!alloc.shares || alloc.shares <= 0) return alloc;
        const scaledRaw = Math.floor((alloc.shares * scaleFactor) / 100) * 100;
        const scaledCny = Math.round(scaledRaw * alloc.current_price);
        const priorAdj  = alloc.floor_adjustment;
        return {
          ...alloc,
          shares:     scaledRaw,
          cny_amount: scaledCny,
          floor_adjustment: priorAdj
            ? `${priorAdj}; then cash-scale to ${scaledRaw} shares`
            : `cash-scale from ${alloc.shares} to ${scaledRaw} shares`,
        };
      });
    }

    const totalDeployed = validated.reduce((s, a) => s + (a.cny_amount ?? 0), 0);
    const remainingCash = Math.round(available_cash - totalDeployed);
    const fundedCount   = validated.filter(a => a.shares > 0).length;
    const skippedCount  = validated.filter(a => !a.shares || a.shares === 0).length;

    const withPct = validated.map(a => ({
      ticker:               a.ticker,
      company:              a.company,
      shares:               a.shares ?? 0,
      cny_amount:           a.cny_amount ?? 0,
      pct_of_portfolio:     total_capital > 0
        ? Math.round(((a.cny_amount ?? 0) / total_capital) * 1000) / 10
        : 0,
      allocation_rationale: a.allocation_rationale ?? null,
      skipped_reason:       a.skipped_reason ?? null,
      floor_adjustment:     a.floor_adjustment ?? null,
    }));

    return formatToolResult({
      validated_allocations: withPct,
      catastrophe_cap_pct_used: capPctLabel,
      summary: {
        total_deployed_cny:  Math.round(totalDeployed),
        remaining_cash_cny:  remainingCash,
        candidates_funded:   fundedCount,
        candidates_skipped:  skippedCount,
        scaled_down:         scaledDown,
        adjustments_made:    adjustments,
      },
    });
  },
});
