/**
 * Compute portfolio allocation facts for a set of new buy candidates.
 *
 * Pure computation — no decisions. Gives the LLM the numbers it needs
 * to reason about cross-candidate allocation: how much cash is deployable,
 * what sector concentrations already exist, how many position slots remain,
 * and the theoretical maximum each candidate could absorb.
 *
 * The LLM uses these facts to decide per-candidate sizing. apply_allocation_floors
 * then enforces catastrophe-prevention hard caps on whatever the LLM proposes.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import type { Portfolio } from './portfolio-state.js';

const REGIME_INVEST_PCT: Record<string, number> = {
  bull_trending:   0.85,
  sector_rotation: 0.75,
  range_bound:     0.65,
  bear_declining:  0.45,
  unknown:         0.65,
};

const CandidateSchema = z.object({
  ticker:     z.string().describe('Bare 6-digit stock code'),
  company:    z.string().describe('Stock name in Chinese'),
  sector:     z.string().describe('Sector name'),
  gate:       z.enum(['approved', 'watch', 'wait', 'rejected']),
  conviction: z.enum(['High', 'Medium', 'Low']),
  current_price: z.number().describe('Current price per share in CNY'),
});

export const COMPUTE_ALLOCATION_FACTS_DESCRIPTION = `
Compute portfolio allocation facts for a set of new buy candidates.

Returns the numbers the LLM needs to reason about cross-candidate allocation:
deployable cash, existing sector concentrations, open position slots, and
theoretical max per candidate. Does NOT make sizing decisions — that is the
LLM's job. After the LLM produces its allocation plan, call apply_allocation_floors
to enforce hard catastrophe-prevention caps.

## When to Use
- research-desk Step 6.5: after buy gate verdicts are read, before writing the JSON file
- Any time you need to understand the current portfolio capacity before allocating

## Returns
- deployable_cash: cash available for new buys (after min_cash_reserve)
- cash_reserve_held: amount locked as reserve
- available_cash: raw cash balance (before reserve deduction)
- open_slots: how many more positions fit within max_positions limit
- current_sector_concentrations: map of sector → current % of total_capital (existing positions only)
- max_sector_headroom: for each sector in candidates, how much % remains before hitting 50% sector cap
- per_candidate_max_shares: for each candidate, max shares buyable if all deployable cash went to just that one
- regime_invest_pct: target investment rate for this regime
- risk_limits: raw limits from portfolio.json for LLM context
`.trim();

export const computeAllocationFactsTool = new DynamicStructuredTool({
  name: 'compute_allocation_facts',
  description: 'Compute deployment capacity facts (cash, sectors, slots) for the LLM to reason about cross-candidate allocation.',
  schema: z.object({
    candidates: z.array(CandidateSchema).describe('Approved/watch candidates to allocate across'),
    portfolio: z.object({
      total_capital:  z.number(),
      available_cash: z.number(),
      positions: z.array(z.object({
        code:         z.string(),
        sector:       z.string().optional(),
        shares:       z.number(),
        avg_cost:     z.number(),
        current_price: z.number().optional(),
      })),
      risk_limits: z.object({
        max_positions:        z.number().optional(),
        max_position_pct:     z.number().optional(),
        min_cash_reserve_pct: z.number().optional(),
      }).optional(),
    }).describe('Current portfolio state from get_portfolio + prices from calc_portfolio_metrics'),
    regime: z.enum(['bull_trending', 'sector_rotation', 'range_bound', 'bear_declining', 'unknown'])
      .describe('Current market regime'),
  }),

  func: async ({ candidates, portfolio, regime }) => {
    const limits     = portfolio.risk_limits ?? {};
    const maxPos     = limits.max_positions        ?? 6;
    const reservePct = limits.min_cash_reserve_pct ?? 10;

    const cashReserve    = portfolio.total_capital * (reservePct / 100);
    const deployableCash = Math.max(0, portfolio.available_cash - cashReserve);
    const openSlots      = Math.max(0, maxPos - portfolio.positions.length);

    // Current sector concentrations from existing positions
    const sectorMV: Record<string, number> = {};
    for (const pos of portfolio.positions) {
      const sector = pos.sector ?? 'unknown';
      const price  = pos.current_price ?? pos.avg_cost;
      sectorMV[sector] = (sectorMV[sector] ?? 0) + pos.shares * price;
    }
    const totalCapital = portfolio.total_capital;
    const currentSectorConcentrations: Record<string, number> = {};
    for (const [sector, mv] of Object.entries(sectorMV)) {
      currentSectorConcentrations[sector] = Math.round((mv / totalCapital) * 1000) / 10;
    }

    // Sector headroom for each candidate's sector (how much % remains before 50% sector cap)
    const SECTOR_CAP_PCT = 50;
    const maxSectorHeadroom: Record<string, number> = {};
    const candidateSectors = [...new Set(candidates.map(c => c.sector))];
    for (const sector of candidateSectors) {
      const current = currentSectorConcentrations[sector] ?? 0;
      maxSectorHeadroom[sector] = Math.max(0, SECTOR_CAP_PCT - current);
    }

    // Theoretical max shares per candidate if all deployable cash went to just that one
    const perCandidateMaxShares: Array<{
      ticker: string; company: string; max_shares: number; max_cny: number;
    }> = candidates.map(c => {
      const rawShares  = Math.floor(deployableCash / c.current_price);
      const lotShares  = Math.floor(rawShares / 100) * 100;
      return {
        ticker:    c.ticker,
        company:   c.company,
        max_shares: lotShares,
        max_cny:   Math.round(lotShares * c.current_price),
      };
    });

    const regimeInvestPct = REGIME_INVEST_PCT[regime] ?? 0.65;

    return formatToolResult({
      deployable_cash:                Math.round(deployableCash),
      cash_reserve_held:              Math.round(cashReserve),
      available_cash:                 portfolio.available_cash,
      open_slots:                     openSlots,
      current_position_count:         portfolio.positions.length,
      max_positions:                  maxPos,
      regime_invest_pct:              Math.round(regimeInvestPct * 100),
      current_sector_concentrations:  currentSectorConcentrations,
      sector_cap_pct:                 SECTOR_CAP_PCT,
      max_sector_headroom_pct:        maxSectorHeadroom,
      per_candidate_max_shares:       perCandidateMaxShares,
      risk_limits:                    limits,
      note: 'These are facts only. Decide per-candidate sizing, then call apply_allocation_floors to enforce hard caps.',
    });
  },
});
