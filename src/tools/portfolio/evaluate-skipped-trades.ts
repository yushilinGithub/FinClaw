/**
 * evaluate_skipped_trades — post-hoc outcome measurement for skipped candidates.
 *
 * Reads the skipped-trades.jsonl log, filters to entries older than
 * `min_days_old` (default 5 trading days), then for each skip fetches the
 * current price from the caller-supplied `prices` map and computes the
 * return since skip. Aggregates by verdict and source.
 *
 * Why the caller passes prices:
 *   - Keeps this tool pure (no network calls) and testable.
 *   - The parent skill (skip-review) fetches prices for all skip codes in one
 *     batched get_sina_stock_info call before calling this tool.
 *
 * Min sample gate:
 *   - Aggregates are marked `low_confidence: true` when count < MIN_SAMPLE.
 *   - The SKILL.md respects this: only inject calibration context into
 *     research-desk when confidence is sufficient (low_confidence = false).
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import type { SkippedTradeEntry } from './skipped-trades.js';

const SKIPPED_FILE  = join(process.cwd(), '.finclaw', 'scratchpad', 'skipped-trades.jsonl');
const MIN_SAMPLE    = 20; // below this, aggregates are low_confidence
const TRADING_DAYS_PER_WEEK = 5;

function msToTradingDays(ms: number): number {
  // Approximation: 5 trading days per 7 calendar days
  const calDays = ms / (1000 * 60 * 60 * 24);
  return Math.round(calDays * (TRADING_DAYS_PER_WEEK / 7));
}

function cutoffDate(minDaysOld: number): string {
  const ms = minDaysOld * (7 / TRADING_DAYS_PER_WEEK) * 24 * 60 * 60 * 1000;
  return new Date(Date.now() - ms).toISOString().slice(0, 10);
}

interface Agg {
  count:           number;
  total_return:    number;   // sum of returns for mean computation
  positive_count:  number;   // returns > 0
  low_confidence:  boolean;
}

function emptyAgg(): Agg {
  return { count: 0, total_return: 0, positive_count: 0, low_confidence: true };
}

function finaliseAgg(a: Agg): {
  count: number; mean_return_pct: number; win_rate_pct: number; low_confidence: boolean;
} {
  const mean  = a.count > 0 ? Math.round((a.total_return / a.count) * 100) / 100 : 0;
  const win   = a.count > 0 ? Math.round((a.positive_count / a.count) * 1000) / 10 : 0;
  return {
    count:            a.count,
    mean_return_pct:  mean,
    win_rate_pct:     win,
    low_confidence:   a.count < MIN_SAMPLE,
  };
}

export const EVALUATE_SKIPPED_TRADES_DESCRIPTION = `
Evaluate post-hoc outcomes of skipped stock candidates.

Reads .finclaw/scratchpad/skipped-trades.jsonl, filters to entries at least
min_days_old trading days old, and joins with caller-supplied current prices
to compute returns since skip. Aggregates by verdict tier and source.

## When to Use
- skip-review skill (weekly): fetch all skip codes first, then call this tool.
- research-desk Step 1: read calibration context before deciding to inject a bias.

## Inputs
- prices: map of stock code → current price in CNY (fetch via get_sina_stock_info first)
- min_days_old: minimum trading days since skip (default 5)
- date_from / date_to: optional ISO date filter on skip date

## Returns
- by_verdict: per-verdict aggregates {count, mean_return_pct, win_rate_pct, low_confidence}
- by_source: per-source aggregates
- per_stock: individual outcomes for the weekly report
- calibration_context: human-readable summary for injecting into research-desk prompt
- skips_missing_price: codes with no price supplied (excluded from aggregates)
`.trim();

export const evaluateSkippedTradesTool = new DynamicStructuredTool({
  name: 'evaluate_skipped_trades',
  description: 'Evaluate post-hoc returns on skipped trade candidates. Caller must supply current prices.',
  schema: z.object({
    prices: z.record(z.string(), z.number()).describe(
      'Map of stock code → current price in CNY. Fetch via get_sina_stock_info for all skip codes first.'
    ),
    min_days_old: z.number().optional().default(5).describe(
      'Only evaluate skips at least this many trading days old. Default 5.'
    ),
    date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(
      'Only include skips on or after this date (YYYY-MM-DD). Defaults to 90 days ago.'
    ),
    date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(
      'Only include skips on or before this date (YYYY-MM-DD). Defaults to today.'
    ),
  }),

  func: async ({ prices, min_days_old, date_from, date_to }) => {
    if (!existsSync(SKIPPED_FILE)) {
      return formatToolResult({
        by_verdict: {}, by_source: {}, per_stock: [],
        calibration_context: 'No skip data available yet — skipped-trades.jsonl not found.',
        skips_missing_price: [],
        total_evaluated: 0,
      });
    }

    const raw = readFileSync(SKIPPED_FILE, 'utf-8').trim();
    if (!raw) {
      return formatToolResult({
        by_verdict: {}, by_source: {}, per_stock: [],
        calibration_context: 'No skip entries yet.',
        skips_missing_price: [],
        total_evaluated: 0,
      });
    }

    const cutoff    = cutoffDate(min_days_old ?? 5);
    const today     = new Date().toISOString().slice(0, 10);
    const fromDate  = date_from ?? new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const toDate    = date_to ?? today;

    const entries: SkippedTradeEntry[] = raw
      .split('\n')
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);

    // Filter to entries that are old enough and within date range
    const eligible = entries.filter(e =>
      e.date <= cutoff &&       // old enough
      e.date >= fromDate &&
      e.date <= toDate
    );

    const byVerdict: Record<string, Agg> = {};
    const bySource:  Record<string, Agg> = {};
    const perStock:  Array<{
      code: string; name: string; sector: string; verdict: string; source: string;
      date: string; price_at_skip: number; current_price: number | null; return_pct: number | null;
      trading_days_held: number;
    }> = [];
    const missingPrice: string[] = [];

    for (const e of eligible) {
      const currentPrice = prices[e.code];
      if (currentPrice === undefined) {
        missingPrice.push(e.code);
        perStock.push({
          code: e.code, name: e.name, sector: e.sector,
          verdict: e.verdict, source: e.source, date: e.date,
          price_at_skip: e.price_at_skip, current_price: null, return_pct: null,
          trading_days_held: msToTradingDays(Date.now() - new Date(e.date).getTime()),
        });
        continue;
      }

      const returnPct = e.price_at_skip > 0
        ? Math.round(((currentPrice - e.price_at_skip) / e.price_at_skip) * 10000) / 100
        : null;

      const tradingDays = msToTradingDays(Date.now() - new Date(e.date).getTime());

      perStock.push({
        code: e.code, name: e.name, sector: e.sector,
        verdict: e.verdict, source: e.source, date: e.date,
        price_at_skip: e.price_at_skip, current_price: currentPrice,
        return_pct: returnPct,
        trading_days_held: tradingDays,
      });

      // Aggregate by verdict
      const vKey = String(e.verdict);
      if (!byVerdict[vKey]) byVerdict[vKey] = emptyAgg();
      if (returnPct !== null) {
        byVerdict[vKey].count++;
        byVerdict[vKey].total_return += returnPct;
        if (returnPct > 0) byVerdict[vKey].positive_count++;
      }

      // Aggregate by source
      const sKey = String(e.source);
      if (!bySource[sKey]) bySource[sKey] = emptyAgg();
      if (returnPct !== null) {
        bySource[sKey].count++;
        bySource[sKey].total_return += returnPct;
        if (returnPct > 0) bySource[sKey].positive_count++;
      }
    }

    // Finalise aggregates
    const verdictFinal: Record<string, ReturnType<typeof finaliseAgg>> = {};
    for (const [k, v] of Object.entries(byVerdict)) verdictFinal[k] = finaliseAgg(v);

    const sourceFinal: Record<string, ReturnType<typeof finaliseAgg>> = {};
    for (const [k, v] of Object.entries(bySource)) sourceFinal[k] = finaliseAgg(v);

    // Build calibration context string
    const lines: string[] = [];
    for (const [verdict, agg] of Object.entries(verdictFinal)) {
      if (agg.low_confidence) {
        lines.push(`${verdict}: ${agg.count} skips (low confidence — need ${MIN_SAMPLE} for reliable signal)`);
      } else {
        const direction = agg.mean_return_pct > 0 ? 'gained' : 'lost';
        lines.push(
          `${verdict}: ${agg.count} skips → mean ${direction} ${Math.abs(agg.mean_return_pct)}% ` +
          `over ~5 trading days (win rate ${agg.win_rate_pct}%)`
        );
      }
    }

    const calibrationContext = lines.length > 0
      ? `Skip calibration (last 90d, min 5-day outcome):\n${lines.join('\n')}`
      : 'Insufficient skip data for calibration.';

    return formatToolResult({
      evaluated_at:        new Date().toISOString(),
      date_range:          { from: fromDate, to: toDate },
      cutoff_date:         cutoff,
      total_eligible:      eligible.length,
      total_evaluated:     perStock.filter(s => s.return_pct !== null).length,
      by_verdict:          verdictFinal,
      by_source:           sourceFinal,
      per_stock:           perStock,
      calibration_context: calibrationContext,
      skips_missing_price: missingPrice,
      note:                missingPrice.length > 0
        ? `${missingPrice.length} codes had no price supplied — fetch via get_sina_stock_info and retry for complete results.`
        : undefined,
    });
  },
});
