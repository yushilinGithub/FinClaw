/**
 * Sina Finance A-share screener.
 *
 * Uses the public Sina Finance Market_Center.getHQNodeData endpoint to screen
 * all ~5,000 A-shares by P/E, P/B, turnover rate, or daily change. No API key required.
 *
 * Covers all use cases previously handled by eastmoney_screener for stock scanning:
 * - Value screening (pe/pb modes) — cheapest profitable A-shares
 * - Market activity (turnover mode) — highest-turnover stocks (hot money flow proxy)
 * - Momentum (change mode) — biggest daily gainers
 *
 * The Sina endpoint is more stable for bulk fundamental screening and not subject
 * to the WAF fingerprint restrictions on push2.eastmoney.com.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const SINA_HQ_URL = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData';

const NODE: Record<string, string> = {
  all:       'hs_a',
  shanghai:  'sh_a',
  shenzhen:  'sz_a',
};

// Approximate page where positive PE starts (asc=1 sort) — saves skipping
// loss-making stocks. Empirically: pages 1–13 are all negative PE, page 14
// is transition, page 15+ is all positive. Start at 13 to catch stragglers.
const PE_SCAN_START_PAGE = 13;
// For PB sort: pages 1–4 have negative PB (negative equity companies).
const PB_SCAN_START_PAGE = 4;
// Turnover/change sorts start from page 1 (no negative-zone skipping needed).
const SIMPLE_SORT_START_PAGE = 1;

interface SinaStock {
  symbol:        string;
  code:          string;
  name:          string;
  trade:         string;
  changepercent: number;
  volume:        number;
  amount:        number;
  per:           number;   // actual P/E ratio (not ×100); negative = loss-making
  pb:            number;   // actual P/B ratio; negative = negative equity
  mktcap:        number;   // total market cap in 万元
  nmc:           number;   // circulating market cap in 万元
  turnoverratio: number;   // turnover rate %
}

interface ScreenedStock {
  rank:              number;
  code:              string;   // e.g. sh600519
  name:              string;
  price:             number;
  change_pct:        number;
  // pe intentionally omitted — screener's `per` field is unreliable (different earnings base
  // from zhisoustock.json). Use get_sina_stock_info for the authoritative P/E.
  pb:                number;
  market_cap_yi:     number;   // total mktcap in 亿
  circ_cap_yi:       number;   // circulating mktcap in 亿
  turnover_pct:      number;
}

async function fetchPage(
  node: string,
  sort: string,
  asc: 0 | 1,
  page: number,
): Promise<SinaStock[] | null> {
  const params = new URLSearchParams({
    node,
    sort,
    asc:    String(asc),
    page:   String(page),
    num:    '100',
    _s_r_a: 'page',
  });
  const url = `${SINA_HQ_URL}?${params}`;
  try {
    const res = await fetch(url, {
      headers: {
        'Referer':    'https://finance.sina.com.cn/',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      logger.warn(`[SinaScreener] HTTP ${res.status} page=${page}`);
      return null;
    }
    const text = await res.text();
    const start = text.indexOf('[');
    if (start === -1) return [];
    return JSON.parse(text.slice(start)) as SinaStock[];
  } catch (e) {
    logger.error(`[SinaScreener] fetch error page=${page}: ${e}`);
    return null;
  }
}

function toCode(s: SinaStock): string {
  return s.symbol.startsWith('sh') ? `sh${s.code}` : `sz${s.code}`;
}

function mktCapYi(s: SinaStock): number {
  return parseFloat((s.mktcap / 10000).toFixed(2));
}

function circCapYi(s: SinaStock): number {
  return parseFloat((s.nmc / 10000).toFixed(2));
}

function isST(s: SinaStock): boolean {
  return s.name.startsWith('ST') || s.name.startsWith('*ST') || s.name.startsWith('退');
}

// ── screening logic ────────────────────────────────────────────────────────────

async function screenByPE(
  node: string,
  minPE: number,
  maxPE: number,
  minCapYi: number,
  excludeST: boolean,
  limit: number,
): Promise<ScreenedStock[]> {
  const results: ScreenedStock[] = [];
  const maxPages = 35;

  for (let page = PE_SCAN_START_PAGE; page <= maxPages && results.length < limit; page++) {
    const rows = await fetchPage(node, 'per', 1, page);
    if (!rows || rows.length === 0) break;

    let exceededMax = false;
    for (const s of rows) {
      if (s.per <= 0) continue;       // loss-making — skip, still in negative zone
      if (s.per < minPE) continue;    // below minimum PE (rarely used)
      if (s.per > maxPE) {            // past our ceiling — since sorted ascending,
        exceededMax = true;           // all subsequent rows/pages will also exceed
        break;
      }
      if (mktCapYi(s) < minCapYi) continue;
      if (excludeST && isST(s)) continue;

      results.push({
        rank:          results.length + 1,
        code:          toCode(s),
        name:          s.name,
        price:         parseFloat(s.trade),
        change_pct:    s.changepercent,
        pb:            parseFloat(s.pb.toFixed(3)),
        market_cap_yi: mktCapYi(s),
        circ_cap_yi:   circCapYi(s),
        turnover_pct:  s.turnoverratio,
      });
      if (results.length >= limit) break;
    }
    // Only stop when we've genuinely passed max_pe — NOT when all stocks were negative.
    // Pages with all-negative PE are the loss-making zone; keep paginating past them.
    if (exceededMax) break;

    // Brief delay to avoid hitting Sina rate limit
    if (page < maxPages) await new Promise(r => setTimeout(r, 200));
  }

  return results;
}

async function screenByPB(
  node: string,
  minPB: number,
  maxPB: number,
  maxPE: number,
  minCapYi: number,
  excludeST: boolean,
  limit: number,
): Promise<ScreenedStock[]> {
  const results: ScreenedStock[] = [];
  const maxPages = 40;

  for (let page = PB_SCAN_START_PAGE; page <= maxPages && results.length < limit; page++) {
    const rows = await fetchPage(node, 'pb', 1, page);
    if (!rows || rows.length === 0) break;

    let allExceedMax = true;
    for (const s of rows) {
      if (s.pb <= 0) continue;               // negative equity
      if (s.pb < minPB) continue;
      if (s.pb > maxPB) { allExceedMax = true; break; }
      allExceedMax = false;
      if (s.per <= 0) continue;              // loss-making — value trap risk
      if (maxPE > 0 && s.per > maxPE) continue;
      if (mktCapYi(s) < minCapYi) continue;
      if (excludeST && isST(s)) continue;

      results.push({
        rank:          results.length + 1,
        code:          toCode(s),
        name:          s.name,
        price:         parseFloat(s.trade),
        change_pct:    s.changepercent,
        pb:            parseFloat(s.pb.toFixed(3)),
        market_cap_yi: mktCapYi(s),
        circ_cap_yi:   circCapYi(s),
        turnover_pct:  s.turnoverratio,
      });
      if (results.length >= limit) break;
    }
    if (allExceedMax) break;

    if (page < maxPages) await new Promise(r => setTimeout(r, 200));
  }

  return results;
}

async function screenBySimpleSort(
  node: string,
  sortField: string,   // 'turnoverratio' or 'changepercent'
  asc: 0 | 1,
  minCapYi: number,
  excludeST: boolean,
  limit: number,
): Promise<ScreenedStock[]> {
  const results: ScreenedStock[] = [];
  const maxPages = 50;

  for (let page = SIMPLE_SORT_START_PAGE; page <= maxPages && results.length < limit; page++) {
    const rows = await fetchPage(node, sortField, asc, page);
    if (!rows || rows.length === 0) break;

    for (const s of rows) {
      if (mktCapYi(s) < minCapYi) continue;
      if (excludeST && isST(s)) continue;

      results.push({
        rank:          results.length + 1,
        code:          toCode(s),
        name:          s.name,
        price:         parseFloat(s.trade),
        change_pct:    s.changepercent,
        pb:            parseFloat(s.pb.toFixed(3)),
        market_cap_yi: mktCapYi(s),
        circ_cap_yi:   circCapYi(s),
        turnover_pct:  s.turnoverratio,
      });
      if (results.length >= limit) break;
    }

    if (page < maxPages) await new Promise(r => setTimeout(r, 200));
  }

  return results;
}

// ── output formatting ──────────────────────────────────────────────────────────

function formatOutput(rows: ScreenedStock[], sortBy: string, date: string): string {
  const modeLabels: Record<string, string> = {
    pe:       'P/E ascending (cheapest profitable)',
    pb:       'P/B ascending (cheapest with positive P/E)',
    turnover: 'Turnover rate descending (hot-money activity)',
    change:   'Daily change% descending (biggest gainers)',
  };
  const modeLabel = modeLabels[sortBy] ?? sortBy;
  let out = `## Sina A-Share Screen — sorted by ${modeLabel} | ${date}\n\n`;
  out += `**Results**: ${rows.length} stocks\n\n`;
  out += `| Rank | Code | Name | Price | P/B | Mkt Cap(亿) | Circ(亿) | Turnover% | Chg% |\n`;
  out += `|------|------|------|-------|-----|-------------|----------|-----------|------|\n`;
  for (const r of rows) {
    const chg = r.change_pct >= 0 ? `+${r.change_pct.toFixed(2)}%` : `${r.change_pct.toFixed(2)}%`;
    out += `| ${r.rank} | ${r.code} | ${r.name} | ¥${r.price} | ${r.pb}x | ${r.market_cap_yi} | ${r.circ_cap_yi} | ${r.turnover_pct.toFixed(2)}% | ${chg} |\n`;
  }
  return out;
}

// ── tool definition ────────────────────────────────────────────────────────────

export const SINA_SCREENER_DESCRIPTION = `
Screen all ~5,000 A-shares by P/E, P/B, turnover rate, or daily change using Sina Finance public data. No API key required.

## When to Use

- **Value screening**: find cheapest profitable A-shares by P/E or P/B (pe/pb modes)
- **Market activity**: find highest-turnover stocks as a hot-money / institutional-flow proxy (turnover mode)
- **Momentum**: find biggest daily gainers for sector rotation signals (change mode)
- Replaces eastmoney_screener for all stock scanning — no WAF issues, no API key required
- Use in parallel with get_sina_stock_info for full candidate generation pipelines

## When NOT to Use

- Individual stock deep-dive (use get_sina_stock_info)
- HK or US stocks (A-shares only)
- Real-time technical data or fund flow per stock (use get_sina_stock_info or baidu_stock_flow)

## Modes

**pe** — Returns cheapest profitable A-shares sorted by P/E ascending (lowest P/E first).
         Loss-making stocks (negative P/E) are automatically excluded.

**pb** — Returns stocks with lowest P/B (book value bargains), profitable only (positive P/E required).
         Sorted by P/B ascending.

**turnover** — Returns A-shares with highest turnover rate descending.
               Use to find stocks with hot-money activity — high turnover is a proxy for institutional interest
               and sector rotation signals. Includes loss-making stocks (P/E may be null).

**change** — Returns A-shares with biggest daily price gain descending.
             Use to identify momentum leaders or sector rotation signals for the current session.
             Includes loss-making stocks (P/E may be null).

## Fields returned

code (sh/sz prefix), name, price, change%, P/B, total market cap (亿), circulating cap (亿), turnover%

**Note**: P/E is intentionally excluded — the screener's internal "per" field uses a different earnings base than zhisoustock.json and is unreliable. Always use get_sina_stock_info for the authoritative P/E ratio.
`.trim();

const SinaScreenerSchema = z.object({
  sort_by: z.enum(['pe', 'pb', 'turnover', 'change']).default('pe')
    .describe('pe = sort by P/E ascending (cheapest profitable); pb = sort by P/B ascending (book value bargains); turnover = highest turnover rate descending (hot-money proxy); change = biggest daily gainers descending (momentum)'),
  max_pe: z.number().default(40)
    .describe('Maximum P/E ratio (e.g. 40 = exclude stocks with P/E > 40x). Applied to both pe and pb modes.'),
  max_pb: z.number().default(5)
    .describe('Maximum P/B ratio for pb mode (e.g. 5 = exclude P/B > 5x). Ignored in pe mode.'),
  min_pe: z.number().default(0)
    .describe('Minimum P/E ratio. Default 0 means all profitable stocks qualify. Rarely needed.'),
  min_market_cap_yi: z.number().default(20)
    .describe('Minimum total market cap in 亿CNY. Default 20亿 to exclude micro-caps.'),
  exclude_st: z.boolean().default(true)
    .describe('Exclude ST and *ST stocks (financially distressed, trading-restricted).'),
  market: z.enum(['all', 'shanghai', 'shenzhen']).default('all')
    .describe('Exchange filter: all A-shares, Shanghai only, or Shenzhen only.'),
  limit: z.number().default(80)
    .describe('Maximum number of results to return. Default 80.'),
});

export const sinaScreener = new DynamicStructuredTool({
  name: 'sina_screener',
  description: 'Screen all A-shares by P/E or P/B for value candidates. No API key needed.',
  schema: SinaScreenerSchema,
  func: async (input) => {
    const today  = new Date().toISOString().slice(0, 10);
    const node   = NODE[input.market] ?? NODE.all;
    const limit  = Math.min(input.limit, 200);

    logger.info(`[SinaScreener] mode=${input.sort_by} max_pe=${input.max_pe} max_pb=${input.max_pb} min_cap=${input.min_market_cap_yi}亿 market=${input.market}`);

    let rows: ScreenedStock[];

    if (input.sort_by === 'pe') {
      rows = await screenByPE(
        node,
        input.min_pe,
        input.max_pe,
        input.min_market_cap_yi,
        input.exclude_st,
        limit,
      );
    } else if (input.sort_by === 'pb') {
      rows = await screenByPB(
        node,
        0,             // min PB — always > 0 (positive equity)
        input.max_pb,
        input.max_pe,
        input.min_market_cap_yi,
        input.exclude_st,
        limit,
      );
    } else if (input.sort_by === 'turnover') {
      rows = await screenBySimpleSort(node, 'turnoverratio', 0, input.min_market_cap_yi, input.exclude_st, limit);
    } else {
      // change
      rows = await screenBySimpleSort(node, 'changepercent', 0, input.min_market_cap_yi, input.exclude_st, limit);
    }

    if (rows.length === 0) {
      logger.warn(`[SinaScreener] 0 results for mode=${input.sort_by}`);
      return formatToolResult({ error: `No stocks found matching the criteria (sort_by=${input.sort_by} max_pe=${input.max_pe} min_cap=${input.min_market_cap_yi}亿)` });
    }

    const text = formatOutput(rows, input.sort_by, today);
    logger.info(`[SinaScreener] returned ${rows.length} stocks`);
    return formatToolResult({ text, stocks: rows });
  },
});
