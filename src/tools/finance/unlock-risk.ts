/**
 * A-share restriction unlock (限售股解禁) risk checker.
 *
 * Fetches the upcoming restricted share unlock schedule for a given stock.
 * Large unlocks (>5% of free float) within 45 days represent a significant
 * supply-side risk that can overwhelm even strong technical setups.
 *
 * Source: East Money datacenter-web API (same as AKShare stock_restricted_release_queue_em)
 * https://data.eastmoney.com/dxf/q/{symbol}.html
 * No API key required.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const EM_URL = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

interface UnlockRow {
  SECURITY_CODE?: string;
  SECURITY_NAME_ABBR?: string;
  FREE_DATE?: string;          // "YYYY-MM-DD"
  ABLE_FREE_SHARES?: number;  // shares scheduled to unlock (万股)
  CURRENT_FREE_SHARES?: number; // actual shares unlocked (万股)
  LIFT_MARKET_CAP?: number;   // unlock market value (万元)
  FREE_RATIO?: number;         // % of free float
  TOTAL_RATIO?: number;        // % of total shares
  FREE_SHARES_TYPE?: string;  // type of restricted shares
  NON_FREE_SHARES?: number;   // remaining locked shares
  B20_ADJCHRATE?: number;     // 20-day return BEFORE unlock
  A20_ADJCHRATE?: number;     // 20-day return AFTER unlock
}

interface UnlockEvent {
  date: string;
  type: string;
  unlock_pct_float: number;   // % of free float unlocking
  unlock_pct_total: number;   // % of total shares
  unlock_shares_wan: number;  // shares in 万股
  market_value_yi: number;    // market value in 亿元
  post20d_return: number | null; // historical avg 20d return after unlock (if available)
}

async function fetchUnlockSchedule(symbol: string): Promise<UnlockRow[]> {
  const params = new URLSearchParams({
    sortColumns: 'FREE_DATE',
    sortTypes: '-1',
    pageSize: '50',
    pageNumber: '1',
    reportName: 'RPT_LIFT_STAGE',
    filter: `(SECURITY_CODE="${symbol}")`,
    columns: 'SECURITY_CODE,SECURITY_NAME_ABBR,FREE_DATE,CURRENT_FREE_SHARES,ABLE_FREE_SHARES,'
      + 'LIFT_MARKET_CAP,FREE_RATIO,NEW,B20_ADJCHRATE,A20_ADJCHRATE,FREE_SHARES_TYPE,TOTAL_RATIO,'
      + 'NON_FREE_SHARES,BATCH_HOLDER_NUM',
    source: 'WEB',
    client: 'WEB',
  });

  const url = `${EM_URL}?${params}`;
  logger.info(`[UnlockRisk] GET ${url}`);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Referer': 'https://data.eastmoney.com/',
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      logger.warn(`[UnlockRisk] HTTP ${res.status} for ${symbol}`);
      return [];
    }
    const body = await res.json() as { result?: { data?: UnlockRow[] } };
    return body?.result?.data ?? [];
  } catch (e) {
    logger.warn(`[UnlockRisk] fetch error for ${symbol}: ${e}`);
    return [];
  }
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const unlockRiskTool = new DynamicStructuredTool({
  name: 'unlock_risk',
  description: 'Check the restricted share unlock (限售股解禁) schedule for an A-share stock. Returns upcoming unlock events with % of free float, market value, and a risk assessment. Large unlocks (>5% of free float in 45 days) are a hard exclusion signal.',
  schema: z.object({
    symbol: z.string().describe(
      'Stock code without prefix, e.g. "600000" or "000001"'
    ),
    days_ahead: z.number().int().min(7).max(180).default(45).describe(
      'How many calendar days ahead to check for upcoming unlocks (default 45)'
    ),
  }),
  func: async ({ symbol, days_ahead }) => {
    // Normalize: strip sh/sz prefix if present
    const code = symbol.replace(/^(sh|sz)/i, '');

    const rows = await fetchUnlockSchedule(code);

    if (rows.length === 0) {
      return formatToolResult({
        text: `Unlock risk: ${code} — no upcoming unlock events found (or no lock-up history). Clean.`,
        symbol: code, events: [], total_pct_float_45d: 0, risk: 'NONE', hard_exclude: false,
      });
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const cutoff = new Date(today);
    cutoff.setDate(today.getDate() + days_ahead);

    // Parse and filter to upcoming events within the window
    const upcoming: UnlockEvent[] = [];
    let totalPctFloat = 0;
    let companyName = '';

    for (const row of rows) {
      if (!row.FREE_DATE) continue;
      const unlockDate = new Date(row.FREE_DATE);
      if (unlockDate < today) continue;       // already passed
      if (unlockDate > cutoff) continue;      // beyond window

      const pctFloat = row.FREE_RATIO ?? 0;
      const pctTotal = row.TOTAL_RATIO ?? 0;
      const sharesWan = (row.ABLE_FREE_SHARES ?? row.CURRENT_FREE_SHARES ?? 0);
      const marketValueYi = (row.LIFT_MARKET_CAP ?? 0) / 10000; // 万元 → 亿元

      totalPctFloat += pctFloat;
      companyName = row.SECURITY_NAME_ABBR ?? companyName;

      upcoming.push({
        date: row.FREE_DATE,
        type: row.FREE_SHARES_TYPE ?? '未知',
        unlock_pct_float: pctFloat,
        unlock_pct_total: pctTotal,
        unlock_shares_wan: sharesWan,
        market_value_yi: parseFloat(marketValueYi.toFixed(2)),
        post20d_return: row.A20_ADJCHRATE ?? null,
      });
    }

    // Risk classification
    let risk: string;
    let riskNote: string;
    if (totalPctFloat > 10) {
      risk = 'CRITICAL';
      riskNote = `${totalPctFloat.toFixed(1)}% of free float unlocks in ${days_ahead} days — HARD EXCLUDE regardless of technical setup`;
    } else if (totalPctFloat > 5) {
      risk = 'HIGH';
      riskNote = `${totalPctFloat.toFixed(1)}% of free float unlocks in ${days_ahead} days — EXCLUDE unless conviction is extremely high`;
    } else if (totalPctFloat > 2) {
      risk = 'MEDIUM';
      riskNote = `${totalPctFloat.toFixed(1)}% of free float unlocks in ${days_ahead} days — note as headwind, proceed with caution`;
    } else if (upcoming.length > 0) {
      risk = 'LOW';
      riskNote = `${totalPctFloat.toFixed(1)}% of free float unlocks in ${days_ahead} days — manageable supply pressure`;
    } else {
      risk = 'NONE';
      riskNote = `No unlock events in the next ${days_ahead} days`;
    }

    // Format output
    let text = `## Unlock Risk: ${companyName || code} (${code})\n\n`;
    text += `**Risk: ${risk}** — ${riskNote}\n\n`;

    if (upcoming.length > 0) {
      text += `**Total unlock in next ${days_ahead} days: ${totalPctFloat.toFixed(2)}% of free float**\n\n`;
      text += '| Date | Type | % of Float | % of Total | Market Value | Post-20d Avg Return |\n';
      text += '|---|---|---|---|---|---|\n';
      for (const e of upcoming) {
        const post = e.post20d_return != null ? `${e.post20d_return.toFixed(1)}%` : 'N/A';
        text += `| ${e.date} | ${e.type} | ${e.unlock_pct_float.toFixed(2)}% | ${e.unlock_pct_total.toFixed(2)}% | ${e.market_value_yi.toFixed(2)}亿 | ${post} |\n`;
      }
    } else {
      text += `No unlock events scheduled in the next ${days_ahead} days.\n`;
    }

    return formatToolResult({
      text,
      symbol: code,
      company: companyName,
      events: upcoming,
      total_pct_float_45d: parseFloat(totalPctFloat.toFixed(2)),
      risk,
      hard_exclude: totalPctFloat > 5,
    });
  },
});

export const UNLOCK_RISK_DESCRIPTION = `
## unlock_risk

Checks the restricted share unlock (限售股解禁) schedule for an A-share stock.

**When to use:**
- Phase 1.5 of stock selection: batch-check all screener candidates before deep analysis
- Any time a stock is identified as a strong candidate — verify no imminent unlock overhang
- When evaluating stocks near their post-IPO / post-restructuring lockup expiry periods

**Risk thresholds (automatically calculated):**
- > 10% of free float in 45 days → **CRITICAL — hard exclude**
- > 5% of free float in 45 days → **HIGH — exclude unless exceptional conviction**
- 2–5% of free float in 45 days → **MEDIUM — note as headwind**
- < 2% of free float in 45 days → **LOW — manageable**
- None → **NONE — clean**

**Why this matters:** Even a stock with perfect technical and flow signals can decline sharply
when major shareholders are legally permitted to sell after lockup expiry. The supply shock
from a large unlock event (especially 首发原股东/大股东) can override all other bullish signals.
Historical average: stocks with >5% unlock see −3% to −8% in the 20 days following unlock.

**Parameters:**
- \`symbol\`: Stock code (e.g., "600000" or "000001")
- \`days_ahead\`: Lookahead window in calendar days (default 45)

**Returns:** Table of upcoming unlock events, total % of free float unlocking, and risk rating.
The \`hard_exclude\` field is \`true\` when total float unlock > 5% — treat this as a pipeline veto.

**Note:** No API key required. Source: East Money datacenter-web public API.
`.trim();
