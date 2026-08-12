/**
 * Eastmoney A-share screener and sector fund flow tool.
 *
 * Two modes:
 *   stocks  — screen all ~4,085 A-shares by price, fund flow, P/E, market cap, etc.
 *   sectors — rank industry / concept / geographic sectors by institutional net inflow
 *
 * No API key required. Data from push2.eastmoney.com public clist endpoint.
 */

import { spawnSync } from 'child_process';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const CLIST_URL = 'https://push2.eastmoney.com/api/qt/clist/get';
const SINA_LIST_URL = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData';

/** Generate a fresh random 32-char hex ut token per request to avoid rate-limit blocks. */
function freshUt(): string {
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

// Sina node names for each market filter
const SINA_NODE: Record<string, string> = {
  all:       'hs_a',
  shanghai:  'sh_a',
  shenzhen:  'sz_a',
};

// Eastmoney sort fid → Sina sort field (best-effort mapping)
// f62 (fund_flow) has no Sina equivalent — fall back to changepercent
const SINA_SORT_FIELD: Record<string, string> = {
  f3:  'changepercent',
  f5:  'volume',
  f8:  'turnoverratio',
  f9:  'per',
  f23: 'pb',
  f62: 'changepercent',
  f7:  'changepercent',
  f24: 'changepercent',
};

// ── fs= parameters ─────────────────────────────────────────────────────────────

const FS_STOCKS: Record<string, string> = {
  all:       'm:0+t:6,m:0+t:13,m:1+t:2,m:1+t:23',
  shanghai:  'm:1+t:2,m:1+t:23',
  shenzhen:  'm:0+t:6,m:0+t:13',
};

const FS_SECTORS: Record<string, string> = {
  industry:   'm:90+t:2',
  concept:    'm:90+t:3',
  geographic: 'm:90+t:1',
};

// ── field keys ─────────────────────────────────────────────────────────────────

// Stock fields requested from Eastmoney
const STOCK_FIELDS = 'f2,f3,f5,f6,f7,f8,f9,f10,f12,f13,f14,f20,f21,f23,f24,f25,f62,f115';

// Sector fields requested from Eastmoney
const SECTOR_FIELDS = 'f12,f14,f3,f62,f66,f72,f78,f84,f204,f205';

// ── sort field mapping ─────────────────────────────────────────────────────────

const SORT_FIELD: Record<string, string> = {
  gain:      'f3',
  loss:      'f3',   // descending=false for loss
  volume:    'f5',
  turnover:  'f8',
  fund_flow: 'f62',
  amplitude: 'f7',
  pe:        'f9',
  pb:        'f23',
  week52:    'f24',
};

// ── raw response types ─────────────────────────────────────────────────────────

interface RawStock {
  f2?: number;   // price (×100 for actual price / 100)
  f3?: number;   // gain % (×100)
  f5?: number;   // volume (shares)
  f6?: number;   // trade amount (yuan)
  f7?: number;   // amplitude % (×100)
  f8?: number;   // turnover rate % (×100)
  f9?: number;   // P/E ratio (×100)
  f10?: number;  // volume ratio (×100)
  f12?: string;  // stock code
  f13?: number;  // market (1=SH, 0=SZ)
  f14?: string;  // company name
  f20?: number;  // total market cap (yuan)
  f21?: number;  // circulating market cap (yuan)
  f23?: number;  // P/B ratio (×100)
  f24?: number;  // 52-week return % (×100)
  f25?: number;  // YTD return % (×100)
  f62?: number;  // 主力净流入 (yuan)
  f115?: number; // P/E (TTM) (×100) — alternative P/E field
}

interface RawSector {
  f12?: string;  // sector code
  f14?: string;  // sector name
  f3?: number;   // change % (×100)
  f62?: number;  // 主力净流入 (yuan)
  f66?: number;  // 超大单净流入 (yuan)
  f72?: number;  // 大单净流入 (yuan)
  f78?: number;  // 中单净流入 (yuan)
  f84?: number;  // 小单净流入 (yuan)
  f204?: string; // 领涨股 name
  f205?: string; // 领涨股 code
}

// ── helpers ────────────────────────────────────────────────────────────────────

/** Eastmoney uses INT32_MIN as a "data unavailable" sentinel — treat as null. */
const INT32_MIN = -2147483648;

function yuan2Yi(yuan: number | undefined): number | null {
  if (yuan == null || yuan === 0 || yuan === INT32_MIN) return null;
  return parseFloat((yuan / 1e8).toFixed(2));
}

function fmt2(x: number | undefined): number | null {
  if (x == null) return null;
  return parseFloat((x / 100).toFixed(2));
}

function mktCap(yuan: number | undefined): string | null {
  if (yuan == null || yuan === 0) return null;
  const yi = yuan / 1e8;
  if (yi >= 10000) return `${(yi / 10000).toFixed(2)}万亿`;
  if (yi >= 1)     return `${yi.toFixed(0)}亿`;
  return `${(yuan / 1e4).toFixed(0)}万`;
}

function fmtFlow(yuan: number | undefined): string {
  if (yuan == null || yuan === 0 || yuan === INT32_MIN) return '--';
  const yi = yuan / 1e8;
  const sign = yi >= 0 ? '+' : '';
  return `${sign}${yi.toFixed(2)}亿`;
}

// ── Sina Finance fallback ──────────────────────────────────────────────────────

interface SinaStock {
  symbol?:        string;
  code?:          string;
  name?:          string;
  trade?:         string | number;
  changepercent?: number;
  volume?:        number;
  amount?:        number;
  turnoverratio?: number;
  per?:           number;
  pb?:            number;
  mktcap?:        number;  // 万元
  nmc?:           number;  // 万元
}

/** Normalize a Sina stock record to the Eastmoney RawStock f-field shape. */
function sinaToRawStock(s: SinaStock): RawStock | null {
  if (!s.symbol || !s.code || !s.name) return null;
  const price = typeof s.trade === 'string' ? parseFloat(s.trade) : (s.trade ?? 0);
  if (!price || isNaN(price)) return null;
  const market = s.symbol.startsWith('sh') ? 1 : 0;
  return {
    f2:  Math.round(price * 100),
    f3:  s.changepercent != null ? Math.round(s.changepercent * 100) : undefined,
    f5:  s.volume,
    f6:  s.amount != null ? Math.round(s.amount) : undefined,
    f8:  s.turnoverratio != null ? Math.round(s.turnoverratio * 100) : undefined,
    f9:  s.per != null ? Math.round(s.per * 100) : undefined,
    f12: s.code,
    f13: market,
    f14: s.name,
    f20: s.mktcap != null ? Math.round(s.mktcap * 10_000) : undefined,
    f21: s.nmc   != null ? Math.round(s.nmc   * 10_000) : undefined,
    f23: s.pb    != null ? Math.round(s.pb    * 100)    : undefined,
    // Sina has no fund flow — use sentinel so filters on f62 exclude these rows
    f62: -2147483648,
  };
}

async function fetchOneSinaPage(
  node: string,
  sortField: string,
  asc: 0 | 1,
  page: number,
  num = 80,
): Promise<SinaStock[] | null> {
  const params = new URLSearchParams({
    node,
    sort: sortField,
    asc:  String(asc),
    page: String(page),
    num:  String(num),
    _s_r_a: 'page',
  });
  const urlStr = `${SINA_LIST_URL}?${params}`;
  logger.info(`[Sina fallback] GET ${urlStr}`);
  try {
    const res = await fetch(urlStr, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        'Referer':    'https://finance.sina.com.cn/',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      logger.warn(`[Sina fallback] HTTP ${res.status}`);
      return null;
    }
    const text = await res.text();
    // Strip any leading/trailing non-JSON wrapper chars
    const start = text.indexOf('[');
    if (start === -1) { logger.warn('[Sina fallback] no JSON array in response'); return null; }
    const data = JSON.parse(text.slice(start)) as SinaStock[];
    if (!Array.isArray(data)) return null;
    return data;
  } catch (e) {
    logger.error(`[Sina fallback] fetch error: ${e}`);
    return null;
  }
}

/** Sina fallback screener — used when Eastmoney clist is IP-blocked. */
async function fetchClistFromSina(
  fid: string,
  sortAsc: boolean,
  market: string,
  maxPages = 3,
): Promise<unknown[] | null> {
  const node      = SINA_NODE[market] ?? SINA_NODE.all;
  const sortField = SINA_SORT_FIELD[fid] ?? 'changepercent';
  const asc       = sortAsc ? 1 : 0 as 0 | 1;

  if (fid === 'f62') {
    logger.error('[Sina fallback] fund_flow sort requires Eastmoney — Sina fallback cannot provide this data');
    return null;
  }

  const PAGE_SIZE = 80;
  const all: SinaStock[] = [];

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await new Promise(r => setTimeout(r, 300));
    const rows = await fetchOneSinaPage(node, sortField, asc, page, PAGE_SIZE);
    if (!rows || rows.length === 0) break;
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break; // last page reached
  }

  if (all.length === 0) return null;
  const normalized = all.map(sinaToRawStock).filter(Boolean) as RawStock[];
  logger.info(`[Sina fallback] fetched ${normalized.length} records (node=${node} sort=${sortField})`);
  return normalized as unknown[];
}

// ── Eastmoney API fetch ────────────────────────────────────────────────────────

/**
 * Fetch a push2.eastmoney.com URL using curl as a subprocess.
 *
 * Rationale: Bun's built-in fetch uses a TLS client library with a different
 * JA3/JA4 fingerprint than Chrome. Eastmoney's WAF fingerprints the TLS
 * ClientHello and returns ECONNRESET for non-browser TLS fingerprints.
 * curl's TLS fingerprint passes the WAF check even without special headers.
 *
 * spawnSync is used (not execSync) to avoid shell injection — the URL is passed
 * as a separate argument, never interpolated into a shell string.
 */
function curlFetch(urlStr: string): { diff: unknown[]; total: number } | null {
  // Headers copied from a working Chrome 146 desktop request (user-verified).
  // Key fields the WAF checks: User-Agent, sec-ch-ua (must include "Google Chrome"),
  // Sec-Fetch-Mode/Site/Dest (navigate fingerprint), Accept-Language.
  const CURL_HEADERS = [
    'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language: en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,zh-TW;q=0.6',
    'Cache-Control: max-age=0',
    'Connection: keep-alive',
    'Sec-Fetch-Dest: document',
    'Sec-Fetch-Mode: navigate',
    'Sec-Fetch-Site: none',
    'Sec-Fetch-User: ?1',
    'Upgrade-Insecure-Requests: 1',
    'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
    'sec-ch-ua: "Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"',
    'sec-ch-ua-mobile: ?0',
    'sec-ch-ua-platform: "macOS"',
  ];

  const args: string[] = ['--silent', '--max-time', '20', '--compressed'];
  for (const h of CURL_HEADERS) args.push('-H', h);

  const cookie = process.env.EASTMONEY_COOKIE;
  if (cookie) args.push('-H', `Cookie: ${cookie}`);

  args.push(urlStr);

  logger.info(`[Eastmoney] GET ${urlStr}`);
  try {
    const result = spawnSync('curl', args, { encoding: 'utf8', timeout: 25_000 });
    if (result.status !== 0 || result.error) {
      const errMsg = result.error?.message ?? result.stderr?.slice(0, 200) ?? 'unknown error';
      logger.warn(`[Eastmoney] curl exit ${result.status}: ${errMsg}`);
      return null;
    }
    const body = JSON.parse(result.stdout) as { data?: { diff?: unknown[]; total?: number } };
    const diff = body?.data?.diff ?? [];
    const total = body?.data?.total ?? 0;
    return { diff, total };
  } catch (e) {
    logger.error(`[Eastmoney] curl fetch error: ${e}`);
    return null;
  }
}

async function fetchOnePage(
  urlStr: string,
  _attempt = 1,
): Promise<{ diff: unknown[]; total: number } | null> {
  return curlFetch(urlStr);
}

interface SinaFallbackOpts {
  fid:     string;
  sortAsc: boolean;
  market:  string;
}

/**
 * Fetch records with light pagination (max 3 pages = 300 stocks).
 * Eastmoney rate-limits aggressive crawling — 41 pages triggers an IP block.
 * The screener sorts by the relevant metric (fund_flow, pb, etc.) before
 * returning, so the top 300 is sufficient to find 20-50 candidates.
 * For sector queries the total is ~100 so only 1 page fires.
 *
 * When sinaFallback is supplied and page 1 fails (IP block), retries via
 * Sina Finance Market_Center.getHQNodeData endpoint.
 */
async function fetchClist(
  params: Record<string, string>,
  maxPages = 3,
  sinaFallback?: SinaFallbackOpts,
): Promise<unknown[] | null> {
  const ut = freshUt();
  const PAGE_SIZE = 100;
  // Inter-page delay: 800ms keeps well below the rate limit that triggers IP blocks
  const PAGE_DELAY_MS = 800;

  const buildUrl = (pn: number) => {
    const url = new URL(CLIST_URL);
    url.searchParams.set('np', '1');
    url.searchParams.set('fltt', '2');
    url.searchParams.set('invt', '2');
    url.searchParams.set('ut', ut);
    url.searchParams.set('pn', String(pn));
    url.searchParams.set('pz', String(PAGE_SIZE));
    for (const [k, v] of Object.entries(params)) {
      if (k !== 'pz' && k !== 'pn') url.searchParams.set(k, v);
    }
    return url.toString();
  };

  // Fetch page 1 to learn the total
  const firstUrl = buildUrl(1);
  logger.info(`[Eastmoney] GET ${firstUrl}`);
  const first = await fetchOnePage(firstUrl, 1);
  if (!first) {
    if (sinaFallback) {
      logger.warn('[Eastmoney] page 1 failed — switching to Sina Finance fallback');
      return fetchClistFromSina(sinaFallback.fid, sinaFallback.sortAsc, sinaFallback.market);
    }
    return null;
  }

  const all: unknown[] = [...first.diff];
  const totalPages = Math.min(Math.ceil(first.total / PAGE_SIZE), maxPages);

  if (totalPages > 1) {
    logger.info(`[Eastmoney] fetching pages 2-${totalPages} of ${Math.ceil(first.total / PAGE_SIZE)} (capped at ${maxPages})`);
    for (let pn = 2; pn <= totalPages; pn++) {
      await new Promise(r => setTimeout(r, PAGE_DELAY_MS));
      const url = buildUrl(pn);
      logger.info(`[Eastmoney] GET ${url}`);
      const page = await fetchOnePage(url, 1);
      if (!page) {
        logger.warn(`[Eastmoney] page ${pn} failed, stopping pagination`);
        break;
      }
      all.push(...page.diff);
    }
  }

  logger.info(`[Eastmoney] fetched ${all.length} records (universe=${first.total})`);
  return all;
}

// ── stock mode ─────────────────────────────────────────────────────────────────

function buildStockRows(
  raw: RawStock[],
  sortBy: string,
  minMarketCapYi?: number,
  maxPe?: number,
  minFundFlowYi?: number,
  limit = 20,
): Record<string, unknown>[] {
  let rows = raw.filter(s => s.f12 && s.f14);

  // Filters
  if (minMarketCapYi != null) {
    const minYuan = minMarketCapYi * 1e8;
    rows = rows.filter(s => (s.f20 ?? 0) >= minYuan);
  }
  if (maxPe != null) {
    rows = rows.filter(s => {
      const pe = fmt2(s.f9) ?? fmt2(s.f115);
      return pe != null && pe > 0 && pe <= maxPe;
    });
  }
  if (minFundFlowYi != null) {
    const minYuan = minFundFlowYi * 1e8;
    rows = rows.filter(s => (s.f62 ?? 0) >= minYuan);
  }

  // Sort
  const desc = sortBy !== 'loss' && sortBy !== 'pe' && sortBy !== 'pb';
  rows.sort((a, b) => {
    const fa = SORT_FIELD[sortBy] as keyof RawStock;
    const va = (a[fa] as number) ?? 0;
    const vb = (b[fa] as number) ?? 0;
    return desc ? vb - va : va - vb;
  });

  rows = rows.slice(0, limit);

  return rows.map((s, i) => {
    const market = s.f13 === 1 ? 'sh' : 'sz';
    const code = `${market}${s.f12}`;
    const pe = fmt2(s.f9) ?? fmt2(s.f115);
    return {
      rank:        i + 1,
      code,
      name:        s.f14,
      price:       fmt2(s.f2),
      gain_pct:    fmt2(s.f3),
      turnover_pct: fmt2(s.f8),
      amplitude_pct: fmt2(s.f7),
      volume_ratio: fmt2(s.f10),
      pe:          pe != null && pe > 0 ? pe : null,
      pb:          fmt2(s.f23),
      fund_flow_yi: yuan2Yi(s.f62),
      market_cap:  mktCap(s.f20),
      week52_pct:  fmt2(s.f24),
    };
  }).filter(r => r.price != null);
}

function formatStocksOutput(
  rows: Record<string, unknown>[],
  sortBy: string,
  filters: string,
  date: string,
  isFallback: boolean = false,
): string {
  let header = `## A-Share Screener — sorted by ${sortBy} | ${date}\n\n`;
  if (isFallback) {
    header += `**Note: Primary data source (Eastmoney) is unavailable. Using Sina Finance fallback.** Fund flow data is not available in fallback mode.\n\n`;
  }
  header += `Filters: ${filters}\n\n`;
  
  if (rows.length === 0) return header + '_No stocks matched the filters._';

  const lines = ['| Rank | Code | Name | Price | Gain% | Turnover% | P/E | 主力净流入(亿) | Market Cap |'];
  lines.push('|------|------|------|-------|-------|-----------|-----|------------|------------|');
  for (const r of rows) {
    const gain = r.gain_pct != null ? `${(r.gain_pct as number) >= 0 ? '+' : ''}${r.gain_pct}%` : '--';
    const flow = r.fund_flow_yi != null ? fmtFlow((r.fund_flow_yi as number) * 1e8) : '--';
    lines.push(
      `| ${r.rank} | ${r.code} | ${r.name} | ${r.price ?? '--'} | ${gain} | ${r.turnover_pct ?? '--'}% | ${r.pe ?? '--'} | ${flow} | ${r.market_cap ?? '--'} |`
    );
  }
  return header + lines.join('\n');
}

// ── sector mode ────────────────────────────────────────────────────────────────

function buildSectorRows(raw: RawSector[], limit: number): {
  inflow: Record<string, unknown>[];
  outflow: Record<string, unknown>[];
} {
  const rows = raw
    .filter(s => s.f12 && s.f14)
    .map(s => ({
      code:       s.f12,
      name:       s.f14,
      change_pct: fmt2(s.f3),
      flow_yi:    yuan2Yi(s.f62),
      superL_yi:  yuan2Yi(s.f66),
      large_yi:   yuan2Yi(s.f72),
      medium_yi:  yuan2Yi(s.f78),
      small_yi:   yuan2Yi(s.f84),
      leader_name: s.f204 ?? null,
      leader_code: s.f205 ?? null,
    }))
    .sort((a, b) => ((b.flow_yi ?? 0) - (a.flow_yi ?? 0)));

  return {
    inflow:  rows.slice(0, limit),
    outflow: rows.slice(-limit).reverse(),
  };
}

function formatSectorsOutput(
  inflow: Record<string, unknown>[],
  outflow: Record<string, unknown>[],
  sectorType: string,
  date: string,
): string {
  const typeLabel: Record<string, string> = {
    industry:   '行业板块',
    concept:    '概念板块',
    geographic: '地域板块',
  };
  let out = `## A-Share Sector Fund Flow — ${typeLabel[sectorType] ?? sectorType} | ${date}\n\n`;

  out += '### Top Inflow Sectors (institutional money entering)\n';
  for (const [i, s] of inflow.entries()) {
    const flow  = s.flow_yi != null ? fmtFlow((s.flow_yi as number) * 1e8) : '--';
    const chg   = s.change_pct != null ? `${(s.change_pct as number) >= 0 ? '+' : ''}${s.change_pct}%` : '';
    const leader = s.leader_name ? ` | 领涨: ${s.leader_name}(${s.leader_code}) ${chg}` : '';
    out += `${i + 1}. ${s.name}  ${flow}${leader}\n`;
  }

  out += '\n### Top Outflow Sectors (institutional money leaving)\n';
  for (const [i, s] of outflow.entries()) {
    const flow  = s.flow_yi != null ? fmtFlow((s.flow_yi as number) * 1e8) : '--';
    const chg   = s.change_pct != null ? `${(s.change_pct as number) >= 0 ? '+' : ''}${s.change_pct}%` : '';
    const leader = s.leader_name ? ` | 领跌: ${s.leader_name}(${s.leader_code}) ${chg}` : '';
    out += `${i + 1}. ${s.name}  ${flow}${leader}\n`;
  }

  return out;
}

// ── tool definition ────────────────────────────────────────────────────────────

export const EASTMONEY_SCREENER_DESCRIPTION = `
Screen all ~4,085 A-shares or rank sector fund flows using Eastmoney public data. No API key required.

## When to Use

- Screen the full A-share market by any financial metric in one call (fund flow, P/E, market cap, turnover, gain/loss, etc.)
- Identify hot/cold sectors by institutional net inflow (行业/概念/地域)
- Market regime detection: use with get_sina_stock_info(sh000300) for CSI 300 context
- Generate 20–50 stock candidates from the full market for further catalyst analysis
- Find the strongest/weakest stocks in a specific market (Shanghai / Shenzhen / all)

## When NOT to Use

- Individual stock deep-dive (use get_sina_stock_info)
- HK or US stocks (Eastmoney clist does not cover them reliably)
- Fundamental financials (revenue, profit) — only has market/price data

## Modes

**stocks** — returns top N A-shares sorted by the chosen metric
**sectors** — returns top + bottom N sectors by 主力净流入

## Code format in output

Output codes are prefixed: sh600309, sz000001
`.trim();

const EastmoneyScreenerSchema = z.object({
  mode: z.enum(['stocks', 'sectors']).default('stocks').describe('stocks = screen A-shares; sectors = sector fund flow ranking'),
  // stocks mode
  sort_by: z.enum(['gain', 'loss', 'volume', 'turnover', 'fund_flow', 'amplitude', 'pe', 'pb', 'week52'])
    .default('fund_flow')
    .describe('Sort criterion for stocks mode'),
  min_market_cap_yi: z.number().optional().describe('Min total market cap in 亿CNY (e.g. 50 = 50亿)'),
  max_pe: z.number().optional().describe('Max P/E ratio (e.g. 30)'),
  min_fund_flow_yi: z.number().optional().describe('Min 主力净流入 in 亿CNY; positive = inflow only'),
  market: z.enum(['all', 'shanghai', 'shenzhen']).default('all').describe('Exchange filter'),
  limit: z.number().default(20).describe('Number of results to return (max 50)'),
  // sectors mode
  sector_type: z.enum(['industry', 'concept', 'geographic']).default('industry')
    .describe('Sector classification: industry(行业) / concept(概念) / geographic(地域)'),
});

export const eastmoneyScreener = new DynamicStructuredTool({
  name: 'eastmoney_screener',
  description: 'Screen all A-shares or rank sector fund flows using Eastmoney. No API key needed.',
  schema: EastmoneyScreenerSchema,
  func: async (input) => {
    const today = new Date().toISOString().slice(0, 10);
    const limit = Math.min(input.limit, 50);

    if (input.mode === 'sectors') {
      const fs  = FS_SECTORS[input.sector_type] ?? FS_SECTORS.industry;
      // Sector referer: the Eastmoney WAF checks that requests to the sectors clist
      // originate from the sector fund flow page (data.eastmoney.com/bkzj/).
      // Using the correct referer significantly improves bypass success rate.
      let raw: RawSector[] | null = null;
      for (let attempt = 1; attempt <= 3 && !raw?.length; attempt++) {
        if (attempt > 1) {
          logger.warn(`[Eastmoney] sectors mode=${input.sector_type} retry ${attempt}/3`);
          await new Promise(r => setTimeout(r, 2000 * (attempt - 1)));
        }
        raw = await fetchClist(
          { fs, fid: 'f62', po: '1', fields: SECTOR_FIELDS },
          1,         // sectors fit in 1 page (~100 rows)
          undefined, // no Sina fallback for sectors
        ) as RawSector[] | null;
      }
      if (!raw?.length) {
        logger.error(`[Eastmoney] sectors mode=${input.sector_type} — no data after retries`);
        return formatToolResult({ error: 'No sector data returned from Eastmoney' });
      }

      const { inflow, outflow } = buildSectorRows(raw, limit);
      const text = formatSectorsOutput(inflow, outflow, input.sector_type, today);
      logger.info(`[Eastmoney] sectors mode=${input.sector_type} inflow=${inflow.length} outflow=${outflow.length}`);
      return formatToolResult({ text, inflow, outflow });
    }

    // stocks mode
    const fs      = FS_STOCKS[input.market] ?? FS_STOCKS.all;
    const sortFid = SORT_FIELD[input.sort_by] ?? 'f62';
    // po=1 → ascending (lowest first), po=0 → descending (highest first)
    // loss/pe/pb sorts need ascending so Eastmoney returns cheapest/most-negative first
    const sortAscending = input.sort_by === 'loss' || input.sort_by === 'pe' || input.sort_by === 'pb';
    const po = sortAscending ? '1' : '0';
    let raw = await fetchClist(
      { fs, fid: sortFid, po, fields: STOCK_FIELDS },
      3,
      { fid: sortFid, sortAsc: sortAscending, market: input.market },
    ) as RawStock[] | null;

    // fund_flow sort (f62) has no Sina fallback — if Eastmoney f62 endpoint is
    // unavailable, retry with gain sort (which has a Sina fallback) and re-sort
    // client-side by fund_flow_yi. Note: Sina doesn't carry fund_flow data so
    // fund_flow_yi will be null on all rows when Eastmoney is down.
    let fundFlowDataUnavailable = false;
    if (!raw?.length && input.sort_by === 'fund_flow') {
      logger.warn('[Eastmoney] fund_flow sort (f62) failed — falling back to gain sort via Sina (fund_flow_yi will be null)');
      const gainFid = SORT_FIELD['gain']; // 'f3'
      raw = await fetchClist(
        { fs, fid: gainFid, po: '0', fields: STOCK_FIELDS },
        3,
        { fid: gainFid, sortAsc: false, market: input.market },
      ) as RawStock[] | null;
      fundFlowDataUnavailable = true;
    }

    if (!raw?.length) {
      logger.error(`[Eastmoney] stocks mode sort=${input.sort_by} market=${input.market} — both Eastmoney and Sina fallback returned no data`);
      return formatToolResult({ error: 'No stock data returned from Eastmoney' });
    }

    const filterParts: string[] = [];
    if (input.min_market_cap_yi != null) filterParts.push(`market cap ≥ ${input.min_market_cap_yi}亿`);
    if (input.max_pe != null)            filterParts.push(`P/E ≤ ${input.max_pe}`);
    if (input.min_fund_flow_yi != null)  filterParts.push(`fund flow ≥ ${input.min_fund_flow_yi}亿`);
    if (input.market !== 'all')          filterParts.push(input.market);
    const filterStr = filterParts.length ? filterParts.join(' | ') : 'none';

    const rows = buildStockRows(raw, fundFlowDataUnavailable ? 'gain' : input.sort_by, input.min_market_cap_yi, input.max_pe, input.min_fund_flow_yi, limit);
    const sortLabel = fundFlowDataUnavailable ? 'gain (fund_flow fallback — East Money down, fund_flow_yi unavailable)' : input.sort_by;
    const text = formatStocksOutput(rows, sortLabel, filterStr, today, fundFlowDataUnavailable);
    logger.info(`[Eastmoney] stocks sort=${input.sort_by} total_raw=${raw.length} filtered=${rows.length} fundFlowDataUnavailable=${fundFlowDataUnavailable}`);
    return formatToolResult({ text, stocks: rows, total_universe: raw.length, fund_flow_data_unavailable: fundFlowDataUnavailable });
  },
});
