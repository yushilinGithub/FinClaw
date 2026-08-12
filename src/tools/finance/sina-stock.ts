/**
 * Sina Finance stock info tool.
 *
 * Single API call to zhisoustock.json returns all of:
 *   - Real-time price, change%, turnover rate, market cap, P/E
 *   - Historical OHLCV K-line (any date range)
 *   - Recent company news (Chinese financial media)
 *   - Company profile (IPO, employees, main business)
 *   - Financial reports (revenue, net profit, ROE, growth rates)
 *
 * Covers CN (A-shares), HK, and US markets. No API key required.
 * Preferred over financialdatasets.ai for CN/HK queries.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { ensureCache, lookupAllOids } from './sina-oid-cache.js';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';
import { computeAllIndicators } from './indicators.js';

const ZHISOUSTOCK_URL = 'http://i.api.stock.weibo.com/stock/zhisoustock.json';

// ── API response types ─────────────────────────────────────────────────────────

interface DailyK {
  day: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  amount: string;
}

interface StockNews {
  title: string;
  url: string;
  wapurl?: string;
  media: string;
  ctime_str: string;
  object_type?: string;
}

interface CompanyInfo {
  CorpName?: string;
  ipoDate?: string;
  price?: string;
  orgType?: string;
  workers?: string;
  mainBusiness?: string;
  maxIncome?: string;
  maxProfit?: string;
  introduction?: string;
}

interface FinanceItem {
  item_field: string;
  item_title: string;
  item_value: string;
  item_display_type: number;
  item_group_no: number;
  item_tongbi: number | string | null;
}

interface FinanceReport2 {
  report_date?: Array<{ date_value: string | number; date_description: string; date_type?: number }>;
  report_list?: Record<string, { data: FinanceItem[] }>;
}

interface PriceInfo {
  jinkai?: string;           // 今开 open
  zuoshou?: string;          // 昨收 prev close
  zuigao?: string;           // 最高 day high
  zuidi?: string;            // 最低 day low
  chengjiaoliang?: number;   // 成交量 (百股) — multiply ×100 for actual shares
  chengjiaoe?: string;       // 成交额 (yuan)
  buy1num?: string; buy1pri?: string;
  buy2num?: string; buy2pri?: string;
  buy3num?: string; buy3pri?: string;
  buy4num?: string; buy4pri?: string;
  buy5num?: string; buy5pri?: string;
  sale1num?: string; sale1pri?: string;
  sale2num?: string; sale2pri?: string;
  sale3num?: string; sale3pri?: string;
  sale4num?: string; sale4pri?: string;
  sale5num?: string; sale5pri?: string;
  hangqingdate?: string;     // quote date
  hangqingtime?: string;     // quote time
  zuixin?: string;           // last price (duplicate of top-level stock_price)
  fallingup_num?: string;    // 涨跌额 (change in yuan)
  upstop?: number;           // 涨停价 upper daily limit
  downstop?: number;         // 跌停价 lower daily limit
  range?: string;            // 振幅% = (high-low)/prevClose
  jiaoyistate?: number;      // 1=trading, 0=suspended
}

interface ZhisouStockData {
  name?: string;
  stock_price?: string;
  fallingup_percent?: string;
  change_rate?: string;
  market_price?: string;
  market_profit?: string; // "市盈率：xx" — P/E ratio
  asset_rate?: string;
  plate?: string;
  link?: string;
  market?: string;
  dailyk?: DailyK[];
  stocknews?: StockNews[];
  companyInfo?: CompanyInfo;
  financeReport2?: FinanceReport2;
  priceinfo?: PriceInfo;
}

// ── Number formatting ──────────────────────────────────────────────────────────

/**
 * Format a raw float string from financeReport2 into human-readable form.
 * - Large monetary values (≥ 1亿): "149.32亿"
 * - Medium values (≥ 1万): "3,842.50万"
 * - Small decimals (ratios/rates, abs < 10): kept as-is (e.g. "0.0800" for 8% ROE)
 * - Others: 2 decimal places
 */
function formatFinanceValue(raw: string): string {
  const num = parseFloat(raw);
  if (isNaN(num)) return raw;
  const abs = Math.abs(num);
  if (abs >= 1e8) return `${(num / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(num / 1e4).toFixed(2)}万`;
  if (abs > 0 && abs < 100) return num.toFixed(4); // ratios, rates, EPS
  return num.toFixed(2);
}

// ── Data extraction helpers ────────────────────────────────────────────────────

/** Parse "最新股价：10.82" → { label: "最新股价", value: "10.82" } */
function parseKv(field: string): { label: string; value: string } | null {
  const sep = field.indexOf('：');
  if (sep < 0) return null;
  const value = field.slice(sep + 1).trim();
  if (!value) return null;
  return { label: field.slice(0, sep).trim(), value };
}

function extractPrice(data: ZhisouStockData): Record<string, string> {
  const result: Record<string, string> = {};
  // Exclude plate — sectors are extracted separately as an array
  for (const raw of [
    data.stock_price,
    data.fallingup_percent,
    data.change_rate,
    data.market_price,
    data.market_profit,
    data.asset_rate,
  ]) {
    if (!raw) continue;
    const kv = parseKv(raw);
    if (kv) result[kv.label] = kv.value;
  }
  return result;
}

/** Parse "所属概念板块：低市盈率、证金持股" → ["低市盈率", "证金持股"] */
function extractSectors(plate?: string): string[] {
  if (!plate) return [];
  const sep = plate.indexOf('：');
  if (sep < 0) return [];
  return plate.slice(sep + 1).split('、').map(s => s.trim()).filter(Boolean);
}

// Financial indicator groups to extract: 1=常用指标, 4=成长能力
const FINANCE_GROUPS = new Set([1, 4]);

function extractMetricsForPeriod(
  report2: FinanceReport2,
  dateEntry: { date_value: string | number; date_description: string },
): Array<{ title: string; value: string; yoy: string | null }> | null {
  const dateVal = String(dateEntry.date_value);
  const report = report2.report_list?.[dateVal];
  if (!report) return null;

  const metrics: Array<{ title: string; value: string; yoy: string | null }> = [];
  for (const item of report.data) {
    if (!FINANCE_GROUPS.has(item.item_group_no)) continue;
    if (item.item_display_type === 1) continue; // group header row
    if (!item.item_value) continue;

    const yoy =
      typeof item.item_tongbi === 'number'
        ? `${(item.item_tongbi * 100).toFixed(2)}%`
        : typeof item.item_tongbi === 'string' && item.item_tongbi
          ? item.item_tongbi
          : null;

    metrics.push({
      title: item.item_title,
      value: formatFinanceValue(item.item_value),
      yoy,
    });
  }
  return metrics.length > 0 ? metrics : null;
}

/**
 * Extract financial data for the latest N periods.
 * Returns an array ordered newest-first, which lets the LLM show trends
 * (e.g. revenue direction, profit recovery) without extra tool calls.
 * Prefers the most recent annual report + the most recent quarterly report
 * when they are different periods; falls back to the two latest available.
 */
function extractFinancials(
  report2: FinanceReport2,
  numPeriods = 2,
): Array<{ period: string; metrics: Array<{ title: string; value: string; yoy: string | null }> }> | null {
  const dates = report2.report_date;
  if (!dates?.length) return null;

  // Pick latest annual (date_type=4) and latest non-annual (date_type≠4), up to numPeriods
  const annuals = dates.filter(d => d.date_type === 4);
  const interims = dates.filter(d => d.date_type !== 4);
  const chosen: typeof dates = [];

  // Add the most recent interim (quarterly/semi) first if available and different from annual
  if (interims.length > 0 && (annuals.length === 0 || interims[0].date_value !== annuals[0].date_value)) {
    chosen.push(interims[0]);
  }
  // Add the most recent annual
  if (annuals.length > 0 && chosen.length < numPeriods) {
    chosen.push(annuals[0]);
  }
  // Fill up to numPeriods with remaining dates not yet chosen
  for (const d of dates) {
    if (chosen.length >= numPeriods) break;
    if (!chosen.some(c => c.date_value === d.date_value)) chosen.push(d);
  }

  const results: Array<{ period: string; metrics: Array<{ title: string; value: string; yoy: string | null }> }> = [];
  for (const dateEntry of chosen) {
    const metrics = extractMetricsForPeriod(report2, dateEntry);
    if (metrics) results.push({ period: dateEntry.date_description, metrics });
  }
  return results.length > 0 ? results : null;
}

function extractCompany(info: CompanyInfo): Record<string, string> {
  const result: Record<string, string> = {};
  const fields: Array<[string, string | undefined]> = [
    ['full_name', info.CorpName],
    ['ipo_date', info.ipoDate],
    ['ipo_price', info.price],
    ['org_type', info.orgType],
    ['employees', info.workers],
    ['main_business', info.mainBusiness],
    ['top_revenue_source', info.maxIncome],
    ['top_profit_source', info.maxProfit],
  ];
  for (const [key, val] of fields) {
    if (val && val !== '--') result[key] = val;
  }
  return result;
}

/**
 * Summarise OHLCV data for long date ranges instead of passing all raw rows.
 * For ranges > RAW_DAYS_THRESHOLD: return period stats + last 5 trading days raw.
 * For short ranges: return all raw rows (useful for recent trend inspection).
 */
const RAW_DAYS_THRESHOLD = 20;

function summariseOhlcv(
  dailyk: DailyK[],
): Record<string, unknown> {
  if (dailyk.length <= RAW_DAYS_THRESHOLD) {
    return {
      rows: dailyk.map(k => ({
        date: k.day, open: k.open, high: k.high,
        low: k.low, close: k.close, volume: k.volume, amount: k.amount,
      })),
    };
  }

  // Newest first (API ordering)
  const closes = dailyk.map(k => parseFloat(k.close));
  const highs  = dailyk.map(k => parseFloat(k.high));
  const lows   = dailyk.map(k => parseFloat(k.low));
  const vols   = dailyk.map(k => parseFloat(k.volume));

  const newestClose = closes[0];
  const oldestClose = closes[closes.length - 1];
  const returnPct   = (((newestClose - oldestClose) / oldestClose) * 100).toFixed(2);
  const avgVol      = Math.round(vols.reduce((a, b) => a + b, 0) / vols.length);
  const periodHigh  = Math.max(...highs).toFixed(3);
  const periodLow   = Math.min(...lows).toFixed(3);

  // Indicators require oldest-first; API returns newest-first — reverse all arrays
  const indicators = computeAllIndicators({
    closes:  closes.slice().reverse(),
    highs:   highs.slice().reverse(),
    lows:    lows.slice().reverse(),
    volumes: vols.slice().reverse(),
  });

  return {
    period: `${dailyk[dailyk.length - 1].day} → ${dailyk[0].day}`,
    trading_days: dailyk.length,
    start_close: oldestClose.toFixed(3),
    end_close: newestClose.toFixed(3),
    return_pct: `${returnPct}%`,
    period_high: periodHigh,
    period_low: periodLow,
    avg_daily_volume: avgVol,
    // Most recent 5 days raw for immediate trend context
    recent_5_days: dailyk.slice(0, 5).map(k => ({
      date: k.day, open: k.open, high: k.high,
      low: k.low, close: k.close, volume: k.volume,
    })),
    ...(Object.keys(indicators).length > 0 ? { indicators } : {}),
  };
}

/**
 * Compute price-to-book ratio (市净率) from current price ÷ NAPS (每股净资产).
 * NAPS is already present in group 1 financials. Injects the result back into
 * the price object so the LLM sees P/B alongside P/E without extra computation.
 * Skipped if either price or NAPS is unavailable or non-positive.
 */
function appendPriceToBook(
  price: Record<string, string>,
  financials: Array<{ period: string; metrics: Array<{ title: string; value: string; yoy: string | null }> }> | null,
): void {
  const priceRaw = price['最新股价'];
  if (!priceRaw) return;
  const currentPrice = parseFloat(priceRaw);
  if (isNaN(currentPrice) || currentPrice <= 0) return;

  if (!financials?.length) return;
  for (const period of financials) {
    const napsItem = period.metrics.find(m => m.title.includes('每股净资产'));
    if (!napsItem) continue;
    const naps = parseFloat(napsItem.value);
    if (isNaN(naps) || naps <= 0) continue;
    price['市净率'] = (currentPrice / naps).toFixed(2);
    return;
  }
}

// ── PriceInfo extraction ───────────────────────────────────────────────────────

/**
 * Extract three derived signals from the priceinfo block:
 *
 *   session — today's live/final candle: open, high, low, close, gap%, candle_position_pct
 *   limits  — daily circuit breakers: upstop/downstop + distance from current price
 *   book    — EOD L2 order book imbalance: bid/ask depth ratio + directional signal
 *
 * candle_position_pct: 0% = closed at day's low (bearish), 100% = closed at high (bullish).
 * book.signal thresholds: ≥3.0 STRONG_ACCUMULATION, ≥1.5 BUY_PRESSURE, ≤0.33 STRONG_DISTRIBUTION.
 */
function extractPriceInfo(
  info: PriceInfo,
  lastPrice: number,
): { session: Record<string, unknown>; limits: Record<string, unknown> | null; book: Record<string, unknown> | null } {
  // ── session ────────────────────────────────────────────────────────────────
  const open      = parseFloat(info.jinkai  ?? '');
  const prevClose = parseFloat(info.zuoshou ?? '');
  const high      = parseFloat(info.zuigao  ?? '');
  const low       = parseFloat(info.zuidi   ?? '');

  const gapPct = (!isNaN(open) && !isNaN(prevClose) && prevClose > 0)
    ? parseFloat(((open - prevClose) / prevClose * 100).toFixed(2))
    : null;

  const candleRange = (!isNaN(high) && !isNaN(low)) ? (high - low) : 0;
  const candlePos   = (candleRange > 0 && lastPrice > 0)
    ? Math.round((lastPrice - low) / candleRange * 100)
    : null;
  const candlePattern = candlePos === null ? null
    : candlePos >= 70 ? 'bullish'
    : candlePos <= 30 ? 'bearish'
    : 'neutral';

  const tradeAmountYi = info.chengjiaoe
    ? parseFloat((parseFloat(info.chengjiaoe) / 1e8).toFixed(2))
    : null;

  const session: Record<string, unknown> = {
    quote_as_of: [info.hangqingdate, info.hangqingtime].filter(Boolean).join(' ') || undefined,
    ...(isNaN(open)      ? {} : { open }),
    ...(isNaN(prevClose) ? {} : { prev_close: prevClose }),
    ...(isNaN(high)      ? {} : { high }),
    ...(isNaN(low)       ? {} : { low }),
    ...(gapPct !== null  ? { gap_pct: `${gapPct >= 0 ? '+' : ''}${gapPct}%` } : {}),
    ...(candlePos !== null ? { candle_position_pct: candlePos, candle_pattern: candlePattern } : {}),
    ...(info.range       ? { amplitude: info.range } : {}),
    ...(info.fallingup_num ? { change_yuan: parseFloat(info.fallingup_num) } : {}),
    ...(info.chengjiaoliang != null ? { volume_shares: info.chengjiaoliang * 100 } : {}),
    ...(tradeAmountYi !== null ? { trade_amount_yi: tradeAmountYi } : {}),
    ...(info.jiaoyistate === 0 ? { suspended: true } : {}),
  };

  // ── limits ─────────────────────────────────────────────────────────────────
  let limits: Record<string, unknown> | null = null;
  if (info.upstop != null && info.downstop != null && lastPrice > 0) {
    const distUp   = parseFloat(((info.upstop   - lastPrice) / lastPrice * 100).toFixed(1));
    const distDown = parseFloat(((lastPrice - info.downstop) / lastPrice * 100).toFixed(1));
    const atLimit  = lastPrice >= info.upstop   * 0.9999 ? 'upstop'
                   : lastPrice <= info.downstop * 1.0001 ? 'downstop'
                   : 'none';
    limits = {
      upstop:              info.upstop,
      downstop:            info.downstop,
      dist_to_upstop_pct:  `+${distUp}%`,
      dist_to_downstop_pct: `-${distDown}%`,
      asymmetry_ratio:     parseFloat((distUp / distDown).toFixed(2)),
      at_limit:            atLimit,
    };
  }

  // ── order book ─────────────────────────────────────────────────────────────
  let book: Record<string, unknown> | null = null;
  const LEVELS = ['1', '2', '3', '4', '5'] as const;
  const bidVol = LEVELS.reduce((s, n) => s + parseFloat((info as Record<string, string>)[`buy${n}num`]  ?? '0'), 0);
  const askVol = LEVELS.reduce((s, n) => s + parseFloat((info as Record<string, string>)[`sale${n}num`] ?? '0'), 0);

  if (bidVol > 0 || askVol > 0) {
    const ratio  = askVol > 0 ? bidVol / askVol : 999;
    const signal = ratio >= 3.0  ? 'STRONG_ACCUMULATION'
                 : ratio >= 1.5  ? 'BUY_PRESSURE'
                 : ratio >= 0.75 ? 'BALANCED'
                 : ratio >= 0.33 ? 'SELL_PRESSURE'
                 : 'STRONG_DISTRIBUTION';

    const bestBid = parseFloat((info as Record<string, string>)['buy1pri']  ?? '0');
    const bestAsk = parseFloat((info as Record<string, string>)['sale1pri'] ?? '0');
    const spreadPct = (bestBid > 0 && bestAsk > 0)
      ? parseFloat(((bestAsk - bestBid) / bestBid * 100).toFixed(3))
      : null;

    book = {
      bid_shares:      Math.round(bidVol),
      ask_shares:      Math.round(askVol),
      imbalance_ratio: parseFloat(ratio.toFixed(2)),
      signal,
      ...(bestBid > 0 ? { best_bid: bestBid } : {}),
      ...(bestAsk > 0 ? { best_ask: bestAsk } : {}),
      ...(spreadPct !== null ? { spread_pct: spreadPct } : {}),
      bids: LEVELS.map(n => ({
        price:  parseFloat((info as Record<string, string>)[`buy${n}pri`]  ?? '0'),
        shares: parseInt((info  as Record<string, string>)[`buy${n}num`]   ?? '0', 10),
      })).filter(b => b.shares > 0),
      asks: LEVELS.map(n => ({
        price:  parseFloat((info as Record<string, string>)[`sale${n}pri`] ?? '0'),
        shares: parseInt((info  as Record<string, string>)[`sale${n}num`]  ?? '0', 10),
      })).filter(a => a.shares > 0),
    };
  }

  return { session, limits, book };
}

// ── API fetch ──────────────────────────────────────────────────────────────────

async function fetchStockData(oid: string, start: string, end: string): Promise<ZhisouStockData | null> {
  const params = new URLSearchParams({ oid, start, end });
  const urlStr = `${ZHISOUSTOCK_URL}?${params}`;
  logger.info(`[SinaStock] GET ${urlStr}`);
  try {
    const res = await fetch(urlStr, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = await res.json() as { code: number; data?: ZhisouStockData };
    if (body.code !== 10000) return null;
    return body.data ?? null;
  } catch (e) {
    logger.error(`[SinaStock] zhisoustock.json oid=${oid}: ${e}`);
    return null;
  }
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const SINA_STOCK_DESCRIPTION = `
Fetches comprehensive stock data for A-shares (CN), Hong Kong (HK), and US-listed stocks from Sina Finance. No API key required — faster and more complete than other tools for CN/HK queries.

## When to Use

- Any query about **A-share or HK stock** price, financials, or company profile
- Stock queries using **Chinese company names** (e.g. 平安银行, 腾讯, 百度)
- When you need **price + financials + company info in a single call** for any CN/HK/US stock
- Historical OHLCV data (K-line) for date range analysis
- Company profile details not available from other tools (IPO date, employees, main business)
- **Note on news**: This tool returns headline-only news snippets as a convenience. For queries primarily about news or recent events, use **chinese_web_search** instead — it returns full article content

## When NOT to Use

- Cryptocurrency prices (use get_market_data)
- SEC filings content (use read_filings)
- Insider trading data (use get_market_data)
- Analyst price targets / estimates (use get_financials)
- Stock screening by criteria (use stock_screener)
- Detailed US balance sheet / cash flow (use get_financials for US stocks)

## Supported Symbol Formats

- A-shares: sz000001, sh600519, bj430047, 000001, 600519
- HK stocks: hk09888, hk00700, 9988.HK, 0700.HK
- US stocks: BIDU, BABA, JD
- Chinese names: 平安银行, 腾讯控股, 百度集团
- Yahoo Finance suffixes: 9988.HK, 600519.SS, 000001.SZ

## Returns (per stock)

- **price**: current price, change%, turnover rate, market cap, P/E
- **session**: today's OHLC, gap% vs prev close, candle_position_pct (0%=closed at low/bearish, 100%=closed at high/bullish), amplitude, quote timestamp
- **limits**: daily circuit breaker prices (涨停/跌停) with distance% from current price and asymmetry ratio — use for risk framing and position sizing
- **book**: EOD L2 order book — bid/ask depth ratio and signal (STRONG_ACCUMULATION / BUY_PRESSURE / BALANCED / SELL_PRESSURE / STRONG_DISTRIBUTION). Imbalance_ratio > 2.5 = institutional accumulation into close. Unique signal not available from any other source.
- **sectors**: concept sector tags parsed from Weibo plate field (e.g. ["低市盈率", "证金持股"])
- **ohlcv**: for short ranges (≤20 days): full daily rows; for long ranges: period summary stats (return%, high/low/avg-volume) + last 5 days raw — saves significant token context
- **news**: recent news from Chinese financial media (up to 8, excluding analyst reports)
- **analyst_reports**: broker research reports (yanbao) separated from news — up to 5, from major brokerages like 银河/国泰海通/天风 — these are high-signal for investment thesis
- **company**: IPO date, employees, main business, top revenue/profit sources
- **financials**: array of 2 periods (most recent interim + most recent annual) with key metrics and YoY% — enables trend analysis without extra tool calls
- **suspended**: true if stock is halted (jiaoyistate=0) — filter these out during screening
`.trim();

const SinaStockInputSchema = z.object({
  symbols: z
    .array(z.string())
    .describe(
      'List of stock symbols or names. Supports: sz000001, sh600519, hk09888, BIDU, 9988.HK, 600519.SS, 平安银行, 腾讯. For dual-listed companies include both names/symbols.'
    ),
  start_date: z
    .string()
    .optional()
    .describe('Start date for OHLCV K-line data in YYYY-MM-DD format. Defaults to 30 days ago.'),
  end_date: z
    .string()
    .optional()
    .describe('End date for OHLCV K-line data in YYYY-MM-DD format. Defaults to today.'),
});

export const getSinaStockInfo = new DynamicStructuredTool({
  name: 'get_sina_stock_info',
  description:
    'Fetches comprehensive stock data (price, K-line, news, company profile, financials) from Sina Finance for A-share, HK, and US stocks. No API key needed. Preferred for CN/HK queries.',
  schema: SinaStockInputSchema,
  func: async (input) => {
    // Default date range: last 30 days
    const today = new Date();
    const thirtyDaysAgo = new Date(today);
    thirtyDaysAgo.setDate(today.getDate() - 30);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);

    const end = input.end_date ?? fmt(today);
    const start = input.start_date ?? fmt(thirtyDaysAgo);

    // Ensure OID lookup table is loaded
    await ensureCache();

    const notFound: string[] = [];
    const seenOids = new Set<string>();

    // Resolve all symbols to OIDs, deduplicate
    const tasks: Array<{ query: string; oid: string }> = [];
    for (const query of input.symbols) {
      const oids = lookupAllOids(query);
      if (oids.length === 0) {
        logger.warn(`[SinaStock] OID not found for '${query}'`);
        notFound.push(query);
        continue;
      }
      for (const oid of oids) {
        if (!seenOids.has(oid)) {
          seenOids.add(oid);
          tasks.push({ query, oid });
        }
      }
    }

    // Fetch all stocks in parallel
    const fetched = await Promise.all(
      tasks.map(async ({ query, oid }) => {
        const data = await fetchStockData(oid, start, end);
        return { query, oid, data };
      })
    );

    const stocks: Record<string, unknown>[] = [];
    const sourceUrls: string[] = [];

    for (const { query, oid, data } of fetched) {
      if (!data) {
        logger.warn(`[SinaStock] No data for '${query}' oid=${oid}`);
        notFound.push(query);
        continue;
      }

      const stock: Record<string, unknown> = {
        name: data.name ?? query,
        market: data.market ?? 'unknown',
        oid,
      };

      // Price snapshot — kept as a local ref so appendPriceToBook can inject 市净率 after financials load
      const priceData = extractPrice(data);
      stock.price = priceData;

      // priceinfo — session candle, daily limits, order book imbalance
      if (data.priceinfo) {
        const lastPriceNum = parseFloat(priceData['最新股价'] ?? '0');
        const { session, limits, book } = extractPriceInfo(data.priceinfo, lastPriceNum);
        if (Object.keys(session).length > 0) stock.session = session;
        if (limits) stock.limits = limits;
        if (book)   stock.book   = book;
        if (data.priceinfo.jiaoyistate === 0) stock.suspended = true;
      }

      // Concept sector tags (parsed from plate field)
      const sectors = extractSectors(data.plate);
      if (sectors.length > 0) stock.sectors = sectors;

      // OHLCV K-line — summarised for long ranges to save context tokens
      if (data.dailyk?.length) {
        stock.ohlcv = summariseOhlcv(data.dailyk);
      }

      // News: split general news from analyst/broker research reports (yanbao)
      if (data.stocknews?.length) {
        const analystnews = data.stocknews
          .filter(n => n.object_type === 'yanbao')
          .slice(0, 5)
          .map(n => ({ title: n.title, source: n.media, time: n.ctime_str, url: n.wapurl ?? n.url }));
        const generalnews = data.stocknews
          .filter(n => n.object_type !== 'yanbao')
          .slice(0, 8)
          .map(n => ({ title: n.title, source: n.media, time: n.ctime_str, url: n.wapurl ?? n.url }));
        if (generalnews.length > 0) stock.news = generalnews;
        if (analystnews.length > 0) stock.analyst_reports = analystnews;
      }

      // Company profile
      if (data.companyInfo) {
        stock.company = extractCompany(data.companyInfo);
      }

      // Financial reports — latest 2 periods (most recent interim + most recent annual)
      // This enables trend analysis (e.g. revenue recovery) without extra tool calls.
      if (data.financeReport2) {
        const financials = extractFinancials(data.financeReport2, 2);
        stock.financials = financials;
        // Derive 市净率 = price ÷ 每股净资产 (NAPS is in group 1, same call, no extra request)
        appendPriceToBook(priceData, financials);
      }

      // Source URL
      if (data.link) {
        sourceUrls.push(data.link);
      }

      stocks.push(stock);
      logger.info(`[SinaStock] Fetched '${data.name}' (${oid})`, stock);
    }

    const result: Record<string, unknown> = { stocks };
    if (notFound.length > 0) result.not_found = notFound;

    logger.info('[SinaStock] get_sina_stock_info result', result);
    return formatToolResult(result, sourceUrls);
  },
});
