/**
 * CNINFO (巨潮资讯网) announcement tool.
 *
 * China's official CSRC-designated disclosure platform for all A-share companies
 * on Shenzhen (SZSE), Shanghai (SSE), and Beijing (BSE) exchanges.
 *
 * Three modes:
 *   recent  — all filings for a stock in last N days (broad scan)
 *   filings — filter by report type: annual / semi_annual / quarterly
 *   search  — keyword search in announcement titles
 *             Key keywords: 质押 (pledge), 减持 (insider sell), 增持 (insider buy),
 *             回购 (buyback), 股权激励 (equity incentive), 分红 (dividend),
 *             年度报告 (annual report), 重大资产 (M&A)
 *
 * No API key required. Source: CNINFO public hisAnnouncement/query endpoint.
 * PDF files are publicly accessible at static.cninfo.com.cn — use web_fetch to read.
 *
 * orgId resolution: the SZSE stock list JSON contains ALL exchanges (SH+SZ+BJ).
 * Exchange is auto-detected from orgId prefix: gssh→SSE, gssz→SZSE, bj→BSE.
 */

import { spawnSync }                    from 'node:child_process';
import { writeFileSync, unlinkSync }    from 'node:fs';
import { tmpdir }                       from 'node:os';
import { join }                         from 'node:path';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

// ── Constants ──────────────────────────────────────────────────────────────────

const STOCK_LIST_URL = 'http://www.cninfo.com.cn/new/data/szse_stock.json';
const SEARCH_URL     = 'http://www.cninfo.com.cn/new/information/topSearch/query';
const QUERY_URL      = 'http://www.cninfo.com.cn/new/hisAnnouncement/query';
const PDF_BASE_URL   = 'http://static.cninfo.com.cn/';

// Announcement category codes — only periodic report filters are confirmed working
const CATEGORY_CODES: Record<string, string> = {
  annual:      'category_ndbg_szsh;',   // 年度报告
  semi_annual: 'category_bndbg_szsh;',  // 半年度报告
  quarterly:   'category_yjdbg_szsh;',  // 一季度/三季度报告
};

const HEADERS = {
  'User-Agent':      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Referer':         'http://www.cninfo.com.cn/new/disclosure/stock',
  'Accept':          'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Origin':          'http://www.cninfo.com.cn',
};

// ── Types ──────────────────────────────────────────────────────────────────────

interface StockEntry {
  code:   string;
  orgId:  string;
  zwjc:   string; // 中文简称
  pinyin: string;
}

interface RawAnnouncement {
  announcementTitle?: string;
  announcementTime?:  number; // Unix ms
  adjunctUrl?:        string;
  announcementType?:  string;
  secCode?:           string;
  secName?:           string;
}

export interface CninfoAnnouncement {
  title:     string;
  date:      string;       // YYYY-MM-DD
  type:      string;       // pipe-separated type codes
  pdf_url:   string;       // full URL for web_fetch
  adjunct:   string;       // relative path (for reference)
}

export interface CninfoMarketHit {
  code:             string;             // e.g. "600519"
  name:             string;             // e.g. "贵州茅台"
  date:             string;             // most recent filing date YYYY-MM-DD
  title:            string;             // most recent matching title
  count:            number;             // filings for this company in window
  pdf_text?:        string;             // extracted PDF text (when include_pdf_text=true)
  pdf_url:          string;             // URL of most recent filing
  filing_subtype?:  InsiderBuySubtype;  // populated for keyword="增持" only
}

// ── In-memory cache ────────────────────────────────────────────────────────────

let stockListCache: StockEntry[] | null = null;
let stockListFetchedAt = 0;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// ── Helpers ────────────────────────────────────────────────────────────────────

function msToDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}


function dateToMs(dateStr: string): number {
  return new Date(dateStr).getTime();
}

function daysAgoDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Normalize stock code: strip sh/sz/bj prefix, strip .SS/.SZ/.HK suffix */
function normalizeCode(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^(sh|sz|bj)/i, '')
    .replace(/\.(ss|sz|hk)$/i, '')
    .trim();
}

/** Detect exchange column from orgId prefix */
function orgIdToColumn(orgId: string): string {
  const lower = orgId.toLowerCase();
  if (lower.startsWith('gssh')) return 'sse';
  if (lower.startsWith('bj'))   return 'bjse';
  return 'szse'; // gssz or unknown
}

// ── API functions ──────────────────────────────────────────────────────────────

/** Fetch and cache the full stock list (all exchanges). */
async function getStockList(): Promise<StockEntry[]> {
  const now = Date.now();
  if (stockListCache && (now - stockListFetchedAt) < CACHE_TTL_MS) {
    return stockListCache;
  }

  logger.info('[CNINFO] Fetching stock list...');
  try {
    const res = await fetch(STOCK_LIST_URL, {
      headers: HEADERS,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as { stockList?: StockEntry[] };
    stockListCache = body.stockList ?? [];
    stockListFetchedAt = now;
    logger.info(`[CNINFO] Stock list cached: ${stockListCache.length} entries`);
    return stockListCache;
  } catch (e) {
    logger.error(`[CNINFO] Stock list fetch failed: ${e}`);
    return stockListCache ?? [];
  }
}

/** Resolve a bare stock code to its CNINFO orgId and company name. */
async function resolveOrgId(code: string): Promise<{ orgId: string; name: string; column: string } | null> {
  // 1. Try the local stock list first (fastest, no extra request)
  const list = await getStockList();
  const match = list.find(s => s.code === code);
  if (match) {
    return {
      orgId:  match.orgId,
      name:   match.zwjc,
      column: orgIdToColumn(match.orgId),
    };
  }

  // 2. Fallback: CNINFO topSearch query (handles edge cases, new listings)
  logger.info(`[CNINFO] Code ${code} not in stock list — trying topSearch`);
  try {
    const body = new URLSearchParams({ keyWord: code, maxNum: '5' });
    const res = await fetch(SEARCH_URL, {
      method:  'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    body.toString(),
      signal:  AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const results = await res.json() as Array<{ code?: string; orgId?: string; zwjc?: string }>;
    const hit = results.find(r => r.code === code);
    if (hit?.orgId) {
      return {
        orgId:  hit.orgId,
        name:   hit.zwjc ?? code,
        column: orgIdToColumn(hit.orgId),
      };
    }
  } catch (e) {
    logger.warn(`[CNINFO] topSearch fallback failed for ${code}: ${e}`);
  }

  return null;
}

/** Query the CNINFO announcement endpoint. */
async function queryAnnouncements(params: {
  code:       string;
  orgId:      string;
  column:     string;
  category:   string;
  keyword:    string;
  dateStart:  string;
  dateEnd:    string;
  pageSize:   number;
  pageNum:    number;
}): Promise<{ total: number; items: RawAnnouncement[] }> {
  const body = new URLSearchParams({
    pageNum:    String(params.pageNum),
    pageSize:   String(params.pageSize),
    column:     params.column,
    tabName:    'fulltext',
    plate:      '',
    stock:      `${params.code},${params.orgId}`,
    searchkey:  params.keyword,
    secid:      '',
    category:   params.category,
    trade:      '',
    seDate:     `${params.dateStart}~${params.dateEnd}`,
    sortName:   '',
    sortType:   '',
    isHLtitle:  'true',
  });

  logger.info(`[CNINFO] POST ${QUERY_URL} code=${params.code} category=${params.category || 'all'} keyword=${params.keyword || 'none'}`);

  try {
    const res = await fetch(QUERY_URL, {
      method:  'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    body.toString(),
      signal:  AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { totalAnnouncement?: number; announcements?: RawAnnouncement[] };
    return {
      total: data.totalAnnouncement ?? 0,
      items: data.announcements ?? [],
    };
  } catch (e) {
    logger.error(`[CNINFO] query failed: ${e}`);
    return { total: 0, items: [] };
  }
}

/** Convert raw API items to clean announcement objects. */
function parseAnnouncements(items: RawAnnouncement[]): CninfoAnnouncement[] {
  return items
    .filter(item => item.announcementTitle && item.announcementTime)
    .map(item => {
      const title = (item.announcementTitle ?? '')
        .replace(/<em>/g, '')
        .replace(/<\/em>/g, '')
        .trim();
      const date    = msToDate(item.announcementTime!);
      const type    = (item.announcementType ?? '').split(';').filter(Boolean).join(' | ');
      const adjunct = item.adjunctUrl ?? '';
      const pdf_url = adjunct ? `${PDF_BASE_URL}${adjunct}` : '';

      return { title, date, type, pdf_url, adjunct };
    });
}

// ── Risk signal extraction ─────────────────────────────────────────────────────

/**
 * From a list of pledge (质押) announcements, extract a risk summary.
 * CNINFO pledge announcements use standard title patterns.
 */
function extractPledgeSignal(announcements: CninfoAnnouncement[]): {
  found:        boolean;
  count:        number;
  latest_date:  string;
  latest_title: string;
  risk_note:    string;
} {
  if (announcements.length === 0) {
    return { found: false, count: 0, latest_date: '', latest_title: '', risk_note: 'No pledge filings found in the search window — pledge risk appears LOW.' };
  }

  // Try to identify high-risk pledge titles (new pledges vs. releases/解除)
  const newPledges = announcements.filter(a =>
    !a.title.includes('解除') && !a.title.includes('解质') && !a.title.includes('到期')
  );
  const releases = announcements.length - newPledges.length;

  const risk_note = newPledges.length > 0
    ? `${newPledges.length} new/ongoing pledge filing(s) found, ${releases} release(s). ` +
      `Fetch the latest PDF to extract the actual pledged share percentage. ` +
      `Hard drop threshold: controlling shareholder pledge > 50% of their total holdings.`
    : `${releases} pledge release(s) found — no new pledge filings. Pledge risk appears LOW.`;

  return {
    found:        announcements.length > 0,
    count:        announcements.length,
    latest_date:  announcements[0]?.date ?? '',
    latest_title: announcements[0]?.title ?? '',
    risk_note,
  };
}

/**
 * From insider selling (减持) announcements, extract a risk summary.
 */
function extractInsiderSellSignal(announcements: CninfoAnnouncement[]): {
  found:        boolean;
  count:        number;
  latest_date:  string;
  latest_title: string;
  risk_note:    string;
} {
  if (announcements.length === 0) {
    return { found: false, count: 0, latest_date: '', latest_title: '', risk_note: 'No insider selling filings found — insider selling risk appears NONE.' };
  }

  // Distinguish plan announcements (预披露) from actual execution reports
  const plans   = announcements.filter(a => a.title.includes('预披露') || a.title.includes('计划'));
  const reports = announcements.filter(a => a.title.includes('进展') || a.title.includes('结果') || a.title.includes('完成'));
  const other   = announcements.length - plans.length - reports.length;

  const risk_note =
    `${announcements.length} insider selling filing(s): ${plans.length} plans, ${reports.length} progress/completion reports, ${other} other. ` +
    `Hard drop trigger: 3+ unique insiders selling within 90 days OR cumulative > 0.5% of total shares. ` +
    `Read individual PDFs to identify seller names and amounts.`;

  return {
    found:        true,
    count:        announcements.length,
    latest_date:  announcements[0]?.date ?? '',
    latest_title: announcements[0]?.title ?? '',
    risk_note,
  };
}

/**
 * From insider buying (增持) announcements, extract a conviction signal.
 * Classifies the most recent filing subtype — critical for distinguishing new
 * commitments (bullish) from mandatory progress reports (neutral/bearish).
 */
function extractInsiderBuySignal(announcements: CninfoAnnouncement[]): {
  found:              boolean;
  count:              number;
  latest_date:        string;
  latest_title:       string;
  filing_subtype:     InsiderBuySubtype;
  is_new_commitment:  boolean;
  signal_note:        string;
} {
  if (announcements.length === 0) {
    return {
      found: false, count: 0, latest_date: '', latest_title: '',
      filing_subtype: 'other', is_new_commitment: false,
      signal_note: 'No insider buying filings found in the search window.',
    };
  }

  const latestTitle = announcements[0]?.title ?? '';
  const subtype     = classifyInsiderBuyFiling(latestTitle);
  const isNew       = subtype === 'new_plan' || subtype === 'other';

  let signal_note: string;
  switch (subtype) {
    case 'progress_update':
      signal_note =
        `${announcements.length} insider buying filing(s) found. ` +
        `⚠️ PROGRESS UPDATE (实施进展公告) — NOT a new commitment. ` +
        `This is a mandatory regulatory disclosure on an existing plan. ` +
        `Slow pace of buying signals low urgency = low conviction. ` +
        `Read the PDF: compute pace_ratio = (spent÷target_min) ÷ (elapsed_days÷total_days). ` +
        `pace_ratio < 0.6 = SLOW (bearish); ≥ 1.5 = AGGRESSIVE (mildly bullish).`;
      break;
    case 'completion':
      signal_note =
        `${announcements.length} insider buying filing(s) found. ` +
        `⚠️ COMPLETION REPORT — plan already fulfilled. ` +
        `Trailing signal; any price impact has already occurred. Do not use as entry catalyst.`;
      break;
    case 'cancelled':
      signal_note =
        `${announcements.length} insider buying filing(s) found. ` +
        `⚠️ CANCELLATION/TERMINATION — the insider buying plan was cancelled. Bearish signal.`;
      break;
    default:
      signal_note =
        `${announcements.length} insider buying filing(s) found — appears to be a NEW COMMITMENT. ` +
        `Read the PDF to confirm: buyer identity, committed amount vs. market cap, and timeline. ` +
        `A controlling shareholder committing ≥1% of total shares is a very strong signal.`;
  }

  return {
    found:             true,
    count:             announcements.length,
    latest_date:       announcements[0]?.date ?? '',
    latest_title:      latestTitle,
    filing_subtype:    subtype,
    is_new_commitment: isNew,
    signal_note,
  };
}

// ── Format output ──────────────────────────────────────────────────────────────

function formatOutput(params: {
  code:          string;
  name:          string;
  mode:          string;
  keyword:       string;
  reportType:    string;
  dateStart:     string;
  dateEnd:       string;
  total:         number;
  announcements: CninfoAnnouncement[];
  pledgeSignal?:      ReturnType<typeof extractPledgeSignal>;
  insiderSellSignal?: ReturnType<typeof extractInsiderSellSignal>;
  insiderBuySignal?:  ReturnType<typeof extractInsiderBuySignal>;
}): { text: string; structured: Record<string, unknown> } {
  const { code, name, mode, keyword, reportType, dateStart, dateEnd, total, announcements } = params;

  const modeLabel = mode === 'search'
    ? `keyword="${keyword}"`
    : mode === 'filings'
      ? `report_type=${reportType}`
      : 'all filings';

  let text = `## CNINFO Announcements: ${name} (${code})\n`;
  text += `Mode: ${modeLabel} | Date: ${dateStart} ~ ${dateEnd} | Total: ${total}\n`;
  text += `Source: 巨潮资讯网 (CSRC-designated official disclosure platform)\n\n`;

  // Risk signals block (shown first — critical for stock selection agents)
  if (params.pledgeSignal) {
    text += `### Pledge Risk Signal (质押)\n`;
    text += `${params.pledgeSignal.risk_note}\n`;
    if (params.pledgeSignal.found) {
      text += `Latest: [${params.pledgeSignal.latest_date}] ${params.pledgeSignal.latest_title}\n`;
    }
    text += '\n';
  }

  if (params.insiderSellSignal) {
    text += `### Insider Selling Signal (减持)\n`;
    text += `${params.insiderSellSignal.risk_note}\n`;
    if (params.insiderSellSignal.found) {
      text += `Latest: [${params.insiderSellSignal.latest_date}] ${params.insiderSellSignal.latest_title}\n`;
    }
    text += '\n';
  }

  if (params.insiderBuySignal) {
    text += `### Insider Buying Signal (增持)\n`;
    text += `${params.insiderBuySignal.signal_note}\n`;
    if (params.insiderBuySignal.found) {
      text += `Latest: [${params.insiderBuySignal.latest_date}] ${params.insiderBuySignal.latest_title}\n`;
    }
    text += '\n';
  }

  // Announcement list
  if (announcements.length === 0) {
    text += `No announcements found for the given parameters.\n`;
  } else {
    text += `### Filings (${announcements.length} shown of ${total} total)\n\n`;
    text += '| # | Date | Title | PDF |\n|---|---|---|---|\n';
    for (let i = 0; i < announcements.length; i++) {
      const a = announcements[i];
      const pdfLink = a.pdf_url ? `[PDF](${a.pdf_url})` : 'N/A';
      text += `| ${i + 1} | ${a.date} | ${a.title} | ${pdfLink} |\n`;
    }

    // Highlight the most recent annual report for web_fetch convenience
    const annualReport = announcements.find(a =>
      a.title.includes('年度报告') && !a.title.includes('摘要') && !a.title.includes('英文')
    );
    if (annualReport && mode !== 'filings') {
      text += `\n> **Latest annual report PDF** (for web_fetch to extract financials):\n`;
      text += `> ${annualReport.pdf_url}\n`;
    }
  }

  text += `\n> To read a PDF: call \`web_fetch(url="<pdf_url>", prompt="Extract ...")\`\n`;

  const structured: Record<string, unknown> = {
    code,
    company:        name,
    mode,
    date_range:     `${dateStart}~${dateEnd}`,
    total,
    announcements,
  };

  if (params.pledgeSignal)      structured.pledge_signal      = params.pledgeSignal;
  if (params.insiderSellSignal) structured.insider_sell_signal = params.insiderSellSignal;
  if (params.insiderBuySignal) {
    structured.insider_buy_signal  = params.insiderBuySignal;
    // Surface subtype at top level for easy agent consumption
    structured.insider_buy_subtype        = params.insiderBuySignal.filing_subtype;
    structured.insider_buy_is_new_commitment = params.insiderBuySignal.is_new_commitment;
  }

  return { text, structured };
}

// ── Market-scan (discovery) ────────────────────────────────────────────────────

// ── PDF text extraction ────────────────────────────────────────────────────────

/**
 * Download a CNINFO PDF and extract its text using pdftotext (poppler-utils).
 * Uses -layout flag to preserve column alignment in financial tables.
 * Returns '' on any failure — never throws.
 */
async function fetchPdfText(pdfUrl: string, maxChars: number): Promise<string> {
  if (!pdfUrl) return '';
  const tmpPath = join(tmpdir(), `cninfo_${Date.now()}_${Math.random().toString(36).slice(2)}.pdf`);
  try {
    const res = await fetch(pdfUrl, {
      headers: {
        'User-Agent': HEADERS['User-Agent'],
        'Referer':    'http://www.cninfo.com.cn/',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(tmpPath, buf);
    const result = spawnSync(
      'pdftotext',
      ['-enc', 'UTF-8', '-layout', tmpPath, '-'],
      { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
    );
    if (result.status !== 0) return '';
    return (result.stdout?.toString('utf8') ?? '').trim().slice(0, maxChars);
  } catch {
    return '';
  } finally {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

/**
 * Titles that look like "增持" but are NOT genuine insider buying decisions.
 * These are passive / technical / administrative filings that should be filtered out.
 */
const FALSE_BUY_PATTERNS = [
  '被动增持',      // passive increase (e.g. from share cancellation)
  '被动增加',      // passive increase phrased differently (e.g. "持股比例被动增加")
  '回购注销',      // buyback cancellation causing % increase
  '触及整数倍',    // crossing percentage threshold passively
  '增资参股',      // capital injection into investee (not self-purchase)
  '持续督导',      // ongoing supervision report mentioning historic increase
  '法律意见书',    // legal opinion letter about a historic increase
  '核查意见',      // verification opinion about a historic increase
  '增资',          // capital increase in a subsidiary
];

function isGenuineInsiderBuy(title: string): boolean {
  return !FALSE_BUY_PATTERNS.some(p => title.includes(p));
}

/**
 * Classifies a genuine 增持 filing into its subtype.
 *
 * Critical distinction:
 *   new_plan        — controlling shareholder commits fresh capital (bullish)
 *   progress_update — mandatory regulatory status report on an existing plan (neutral/bearish)
 *   completion      — plan fulfilled, buying already happened (trailing signal)
 *   cancelled       — plan terminated (bearish)
 *
 * Misclassifying a progress_update as a new_plan was the root cause of the
 * 弘亚数控 (002833) false positive on 2026-04-20.
 */
export type InsiderBuySubtype =
  | 'new_plan'        // 增持计划公告 — new commitment, most bullish
  | 'progress_update' // 实施进展公告 — status report, neutral to bearish if pace is slow
  | 'completion'      // 实施完毕/增持完成 — trailing signal, buying already done
  | 'cancelled'       // 终止/取消 — bearish
  | 'other'           // unclassified genuine buy

export function classifyInsiderBuyFiling(title: string): InsiderBuySubtype {
  if (title.includes('实施进展') || (title.includes('进展') && title.includes('增持'))) return 'progress_update';
  if (title.includes('实施完毕') || title.includes('实施完成') || title.includes('增持计划完成') || title.includes('增持完成')) return 'completion';
  if (title.includes('终止') || title.includes('取消')) return 'cancelled';
  if (
    title.includes('增持计划') ||
    title.includes('增持股份计划') ||
    title.includes('增持公司股份') ||
    title.includes('首次增持') ||
    title.includes('拟增持')
  ) return 'new_plan';
  return 'other';
}

/**
 * Query CNINFO without a specific stock — market-wide search.
 * Returns raw list of (code, name, title, date, pdf_url) deduplicated by company.
 */
async function queryMarketWide(params: {
  keyword:    string;
  dateStart:  string;
  dateEnd:    string;
  maxResults: number;  // max unique companies to return
  filterFn?:  (title: string) => boolean;
}): Promise<{ total: number; hits: CninfoMarketHit[] }> {
  const PAGE_SIZE = 50;  // fetch more pages to get a clean deduplicated set
  const allItems: RawAnnouncement[] = [];
  let totalFromAPI = 0;

  // Fetch first 2 pages to get enough variety for deduplication
  for (let page = 1; page <= 2; page++) {
    const body = new URLSearchParams({
      pageNum:   String(page),
      pageSize:  String(PAGE_SIZE),
      column:    '',        // empty = all exchanges
      tabName:   'fulltext',
      plate:     '',
      stock:     '',        // empty = all companies
      searchkey: params.keyword,
      secid:     '',
      category:  '',
      trade:     '',
      seDate:    `${params.dateStart}~${params.dateEnd}`,
      sortName:  '',
      sortType:  '',
      isHLtitle: 'true',
    });

    logger.info(`[CNINFO/market] keyword="${params.keyword}" page=${page}`);
    try {
      const res = await fetch(QUERY_URL, {
        method:  'POST',
        headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
        body:    body.toString(),
        signal:  AbortSignal.timeout(15_000),
      });
      if (!res.ok) break;
      const data = await res.json() as { totalAnnouncement?: number; announcements?: RawAnnouncement[] };
      if (page === 1) totalFromAPI = data.totalAnnouncement ?? 0;
      const items = data.announcements ?? [];
      allItems.push(...items);
      if (items.length < PAGE_SIZE) break; // last page
    } catch (e) {
      logger.error(`[CNINFO/market] page ${page} error: ${e}`);
      break;
    }
  }

  // Deduplicate by stock code — keep most recent filing per company
  const byCode = new Map<string, { name: string; date: string; title: string; adjunct: string; count: number }>();

  for (const item of allItems) {
    const code  = item.secCode ?? '';
    const name  = item.secName ?? '';
    const title = (item.announcementTitle ?? '').replace(/<em>/g, '').replace(/<\/em>/g, '').trim();
    const date  = msToDate(item.announcementTime ?? 0);
    const adj   = item.adjunctUrl ?? '';

    if (!code || code.length !== 6) continue;  // A-shares have exactly 6 digits; skip HK (5 digits) and malformed

    // Require keyword to appear in the title (CNINFO does full-text search including body —
    // this prevents body-only matches from polluting the results)
    if (!title.includes(params.keyword)) continue;

    // Apply optional filter (e.g. genuine insider buy check)
    if (params.filterFn && !params.filterFn(title)) continue;

    const existing = byCode.get(code);
    if (!existing) {
      byCode.set(code, { name, date, title, adjunct: adj, count: 1 });
    } else {
      existing.count++;
      // Keep most recent — but only update title/date if the new filing also passes the filter
      // (prevents a filtered-out filing from overwriting the displayed title)
      const passesFilter = !params.filterFn || params.filterFn(title);
      if (date > existing.date && passesFilter) {
        existing.date  = date;
        existing.title = title;
        existing.adjunct = adj;
      }
    }
  }

  // Sort by most recent filing date, then by filing count (more filings = stronger signal)
  const sorted = Array.from(byCode.entries())
    .sort(([, a], [, b]) => {
      if (b.date !== a.date) return b.date.localeCompare(a.date);
      return b.count - a.count;
    })
    .slice(0, params.maxResults);

  const hits: CninfoMarketHit[] = sorted.map(([code, v]) => {
    const hit: CninfoMarketHit = {
      code,
      name:    v.name,
      date:    v.date,
      title:   v.title,
      count:   v.count,
      pdf_url: v.adjunct ? `${PDF_BASE_URL}${v.adjunct}` : '',
    };
    if (params.keyword === '增持') {
      hit.filing_subtype = classifyInsiderBuyFiling(v.title);
    }
    return hit;
  });

  return { total: totalFromAPI, hits };
}

/** Format market-scan output. */
function formatMarketScanOutput(params: {
  keyword:   string;
  dateStart: string;
  dateEnd:   string;
  total:     number;
  hits:      CninfoMarketHit[];
  scanType:  string;
}): { text: string; structured: Record<string, unknown> } {
  const { keyword, dateStart, dateEnd, total, hits, scanType } = params;

  let text = `## CNINFO Market Discovery: ${scanType}\n`;
  text += `Keyword: "${keyword}" | Date: ${dateStart} ~ ${dateEnd}\n`;
  text += `Total filings across all A-shares: ${total} | Unique companies shown: ${hits.length}\n`;
  text += `Source: 巨潮资讯网 — CSRC official disclosure platform\n\n`;

  if (hits.length === 0) {
    text += `No companies found matching "${keyword}" in ${dateStart} ~ ${dateEnd}.\n\n`;
    text += `**Diagnostic**: totalAnnouncement from API = ${total}. `;
    if (total === 0) {
      text += `The CNINFO API returned 0 filings. Possible causes: (1) no filings exist in this window — try days_back=30 or days_back=60; (2) transient API issue — retry the same call once.\n`;
    } else {
      text += `The API returned ${total} filings but all were filtered out (non-6-digit codes for HK stocks, or false-positive filter for 增持). This is unexpected — please retry with days_back=30.\n`;
    }
  } else {
    text += `| # | Code | Company | Latest Filing Date | Filings | Title (latest) |\n`;
    text += `|---|---|---|---|---|---|\n`;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      let titleDisplay = h.title.length > 45 ? h.title.slice(0, 45) + '…' : h.title;
      // Annotate non-new-commitment subtypes inline so agents see the warning immediately
      if (h.filing_subtype === 'progress_update') titleDisplay += ' ⚠️[PROGRESS_UPDATE]';
      else if (h.filing_subtype === 'completion')      titleDisplay += ' ℹ️[COMPLETION]';
      else if (h.filing_subtype === 'cancelled')       titleDisplay += ' 🚫[CANCELLED]';
      text += `| ${i + 1} | ${h.code} | ${h.name} | ${h.date} | ${h.count} | ${titleDisplay} |\n`;
      if (h.pdf_text) {
        const snippet = h.pdf_text.replace(/\s+/g, ' ').slice(0, 300);
        text += `> PDF: ${snippet}${h.pdf_text.length > 300 ? '…' : ''}\n`;
      }
    }
    text += `\n`;

    // Subtype warning block for 增持 scans — agents must see this before scoring
    if (keyword === '增持') {
      const nonNew = hits.filter(h => h.filing_subtype && h.filing_subtype !== 'new_plan' && h.filing_subtype !== 'other');
      if (nonNew.length > 0) {
        text += `⚠️ **增持 Subtype Warnings** — the following are NOT new buying commitments:\n`;
        for (const h of nonNew) {
          if (h.filing_subtype === 'progress_update') {
            text += `- **${h.name} (${h.code})**: PROGRESS_UPDATE — 实施进展公告 is a regulatory status report on an existing plan, NOT a new capital commitment. Score based on pace analysis (PDF required), NOT count. Default score: 0 until pace is verified.\n`;
          } else if (h.filing_subtype === 'completion') {
            text += `- **${h.name} (${h.code})**: COMPLETION — buying plan already fulfilled. Trailing signal; do not use as entry catalyst. Score: 0.\n`;
          } else if (h.filing_subtype === 'cancelled') {
            text += `- **${h.name} (${h.code})**: CANCELLED — insider buying plan was terminated. Bearish. Score: 0. Exclude from candidates.\n`;
          }
        }
        text += `\n`;
      }
    }

    text += `**Stock codes for next step** (pass to get_sina_stock_info or catalyst-checker):\n`;
    const codes = hits.map(h => h.code).join(', ');
    text += `\`${codes}\`\n`;
  }

  text += `\n> Next: run unlock_risk + get_cninfo_announcements pledge/sell checks on each candidate.\n`;
  text += `> Then run get_sina_stock_info for financial gates (ROE, P/E, 52w position).\n`;

  return {
    text,
    structured: {
      keyword,
      scan_type:  scanType,
      date_range: `${dateStart}~${dateEnd}`,
      total_filings: total,
      unique_companies: hits.length,
      hits,
      codes: hits.map(h => h.code),
    },
  };
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const CNINFO_DESCRIPTION = `
## get_cninfo_announcements

Fetches official regulatory filings from CNINFO (巨潮资讯网), the CSRC-designated disclosure platform
for all A-share companies (SZSE + SSE + BSE). No API key required.

## When to Use

**Stock selection — Phase 1.5 risk gates:**
- Check pledge risk: \`mode="search", keyword="质押"\` → hard drop if controlling shareholder pledged >50%
- Check insider selling: \`mode="search", keyword="减持"\` → hard drop if 3+ insiders selling in 90 days
- Check insider buying: \`mode="search", keyword="增持"\` → upgrade conviction signal

**Fundamentals analysis — annual report extraction:**
- Get latest annual report PDF: \`mode="filings", report_type="annual"\`
- Then \`web_fetch\` the PDF URL to extract: segment revenue, true FCF (OCF − Capex), related party transactions

**News/macro — event pre-pass:**
- Get all recent filings before web search: \`mode="recent", days_back=30\`
- Use confirmed CNINFO events as anchors for web search queries

**Discovery — new signal classes:**
- Insider buying scan: \`mode="search", keyword="增持"\`
- Equity incentive tracker: \`mode="search", keyword="股权激励"\`
- Buyback scanner: \`mode="search", keyword="回购"\`

## Modes

| Mode | Description | Key param |
|---|---|---|
| \`recent\` | All filings for ONE stock in last N days | \`code\` required, \`days_back\` (default 90) |
| \`filings\` | Filter ONE stock by report type | \`code\` required, \`report_type\`: annual / semi_annual / quarterly |
| \`search\` | Keyword search for ONE stock | \`code\` required, \`keyword\` |
| \`market_scan\` | **Market-wide discovery** — search ALL A-shares for a keyword | \`code\` NOT needed, \`keyword\` required |

## market_scan — Stock Discovery Mode

Searches across the entire A-share market without requiring a stock code.
Returns a **deduplicated list of unique companies** that filed matching announcements.

**Key discovery keywords:**
- \`"增持"\` — insider buying (controlling shareholders or executives buying their own stock)
- \`"股权激励"\` — equity incentive plans (management's performance targets = implicit forward guidance)
- \`"业绩预增"\` — profit upgrade pre-announcements (company pre-announcing an earnings beat)
- \`"扭亏为盈"\` — loss-to-profit turnarounds
- \`"业绩预告"\` — broad earnings previews (positive direction only — filter by title)
- \`"业绩快报"\` — preliminary earnings flash reports (actual preliminary numbers)
- \`"重大合同"\` — major contract wins
- \`"中标"\` — confirmed bid/tender wins (contract amount usually in PDF)
- \`"回购"\` — new buyback announcements (filter out "注销" — those are administrative restricted-stock cancellations, not bullish buybacks)
- \`"定增"\` — private placement (PDF tells you if it's growth capex or distress financing)

**Genuine insider buy filter**: the tool automatically removes false positives (passive %, legal opinion letters, supervisor reports) and returns only genuine insider purchase decisions.

## PDF Text Extraction (market_scan only)

Set \`include_pdf_text=true\` to have the tool download and extract every hit's PDF in parallel using
\`pdftotext -layout\` (preserves financial table column alignment). Each hit gains a \`pdf_text\` field
truncated to \`pdf_chars_per_doc\` (default 2000 chars).

This eliminates the need for separate \`web_fetch\` calls per PDF — the agent receives filing text
in the same response as the announcement list. Requires \`poppler-utils\` (pdftotext) to be installed.

**Recommended date windows:**
- \`"增持"\` → \`days_back=14\` (fast-moving signal, file within 3 days of transaction)
- \`"股权激励"\` → \`days_back=30\` (plans take time to appear)
- \`"业绩预增"\` → \`days_back=30\` (seasonal — heavy around quarterly reporting)

## Code Format (for single-stock modes)

Use sh/sz prefix (sh600519, sz000001) or bare code (600519). SH and SZ stocks are both supported.

## PDF Access

Every result includes a \`pdf_url\` pointing to \`static.cninfo.com.cn\`. These are publicly accessible.
Use \`web_fetch(url=pdf_url, prompt="...")\` to read annual report content.

## Pre-computed Risk Signals

When \`keyword="质押"\`, the tool automatically extracts a \`pledge_signal\` block with risk assessment.
When \`keyword="减持"\`, it extracts an \`insider_sell_signal\` block.
When \`keyword="增持"\`, it extracts an \`insider_buy_signal\` block.

## When NOT to Use

- Real-time price, fund flow, order book → use \`get_sina_stock_info\` or \`baidu_stock_flow\`
- HK or US stocks → CNINFO only covers mainland A-shares
- Bulk market screening by P/E or turnover → use \`sina_screener\`
`.trim();

const CninfoSchema = z.object({
  code: z.string().optional().describe(
    'Stock code: sh600519, sz000001, or bare 600519. NOT required for mode=market_scan.'
  ),
  mode: z.enum(['recent', 'filings', 'search', 'market_scan']).describe(
    'recent=all filings last N days | filings=filter by report type | search=keyword search in titles | market_scan=discovery across ALL A-shares (no code needed)'
  ),
  report_type: z.enum(['annual', 'semi_annual', 'quarterly']).optional().describe(
    'For mode=filings: annual (年报) | semi_annual (半年报) | quarterly (季报)'
  ),
  keyword: z.string().optional().describe(
    'For mode=search or market_scan: 质押|减持|增持|回购|股权激励|业绩预增|业绩快报|重大合同|分红|年度报告'
  ),
  days_back: z.number().int().min(1).max(730).default(90).describe(
    'How many days back to search (default 90). For market_scan 增持: use 14. For 股权激励/业绩预增: use 30. Ignored if date_start/date_end are provided.'
  ),
  date_start: z.string().optional().describe(
    'Explicit start date YYYY-MM-DD (e.g. "2026-04-14"). Overrides days_back when provided. Use for post-close daily scans.'
  ),
  date_end: z.string().optional().describe(
    'Explicit end date YYYY-MM-DD inclusive (e.g. "2026-04-15"). Use with date_start for a precise window. Defaults to today if date_start is provided but date_end is omitted.'
  ),
  page_size: z.number().int().min(5).max(100).default(20).describe(
    'For single-stock modes: results to return (default 20, max 50). For market_scan: max unique companies to return (default 30, max 100).'
  ),
  include_pdf_text: z.boolean().optional().default(false).describe(
    'market_scan only: when true, fetch and extract the PDF text for every hit in parallel using pdftotext (-layout flag preserves financial table columns). ' +
    'Populates pdf_text on each hit. Eliminates the need for separate web_fetch calls per document. ' +
    'Requires poppler-utils to be installed. Default: false.'
  ),
  pdf_chars_per_doc: z.number().int().min(500).max(8000).optional().default(2000).describe(
    'Maximum characters of PDF text per document when include_pdf_text=true. ' +
    'Default 2000 — captures financial summary and key findings without flooding context window.'
  ),
});

export const cninfoAnnouncementsTool = new DynamicStructuredTool({
  name: 'get_cninfo_announcements',
  description: `Fetch official A-share regulatory filings from CNINFO (巨潮资讯). Four modes:
- market_scan (NO code needed) — search ALL A-shares at once for a keyword: 增持/股权激励/业绩预增/回购/重大合同. Use this for discovery.
- search — keyword search for ONE stock (code required): 质押/减持/增持/股权激励
- recent — all filings for ONE stock in last N days (code required)
- filings — annual/semi_annual/quarterly reports for ONE stock (code required)
Returns filing list with PDF URLs and pre-computed risk signals (pledge_signal, insider_sell_signal, insider_buy_signal).`,
  schema: CninfoSchema,

  func: async (input) => {
    // Explicit date range takes precedence over days_back
    const dateEnd   = input.date_end   ?? (input.date_start ? todayDate() : todayDate());
    const dateStart = input.date_start ?? daysAgoDate(input.days_back);

    // ── market_scan mode (no stock code required) ────────────────────────────
    if (input.mode === 'market_scan') {
      const keyword = (input.keyword ?? '').trim();
      if (!keyword) {
        return formatToolResult({
          error: `mode="market_scan" requires a keyword (e.g. "增持", "股权激励", "业绩预增", "回购", "重大合同")`,
        });
      }

      const maxCompanies = Math.min(input.page_size, 100);

      // Apply genuine-insider-buy filter only for 增持 keyword
      const filterFn = keyword === '增持' ? isGenuineInsiderBuy : undefined;

      const SCAN_LABELS: Record<string, string> = {
        '增持':    'Insider Buying (增持) — Controlling Shareholders & Executives',
        '股权激励': 'Equity Incentive Plans (股权激励) — Management Performance Targets',
        '业绩预增': 'Profit Upgrade Alerts (业绩预增) — Earnings Beats Pre-Announced',
        '业绩快报': 'Preliminary Earnings Flash (业绩快报)',
        '回购':    'Share Buyback Programs (回购)',
        '重大合同': 'Major Contract Wins (重大合同)',
        '中标':    'Bid / Tender Wins (中标)',
        '减持':    'Insider Selling (减持) — Market-wide Distribution Monitor',
      };
      const scanType = SCAN_LABELS[keyword] ?? `Market Scan: "${keyword}"`;

      logger.info(`[CNINFO/market_scan] keyword="${keyword}" days=${input.days_back} maxCompanies=${maxCompanies}`);
      const { total, hits } = await queryMarketWide({ keyword, dateStart, dateEnd, maxResults: maxCompanies, filterFn });

      // Fetch PDF text in parallel when requested (pdftotext, -layout for table structure)
      if (input.include_pdf_text) {
        const maxChars = input.pdf_chars_per_doc ?? 2000;
        const pdfTexts = await Promise.all(
          hits.map(h => h.pdf_url ? fetchPdfText(h.pdf_url, maxChars) : Promise.resolve(''))
        );
        hits.forEach((h, i) => { if (pdfTexts[i]) h.pdf_text = pdfTexts[i]; });
      }

      const { text, structured } = formatMarketScanOutput({ keyword, dateStart, dateEnd, total, hits, scanType });
      logger.info(`[CNINFO/market_scan] keyword="${keyword}" total=${total} unique_companies=${hits.length}`);
      return formatToolResult({ text, ...structured });
    }

    // ── single-stock modes (recent / filings / search) ───────────────────────
    const rawCode = (input.code ?? '').trim();
    if (!rawCode) {
      return formatToolResult({
        error: `mode="${input.mode}" requires a stock code (e.g. "sh600519", "sz000001", "600519"). Use mode="market_scan" to search without a code.`,
      });
    }

    const code = normalizeCode(rawCode);
    if (!/^\d{6}$/.test(code)) {
      return formatToolResult({
        error: `Invalid code '${rawCode}'. Expected 6-digit code (e.g. 600519, sh600519, sz000001).`,
      });
    }

    if (input.mode === 'filings' && !input.report_type) {
      return formatToolResult({
        error: `mode="filings" requires report_type: "annual", "semi_annual", or "quarterly"`,
      });
    }
    if (input.mode === 'search' && !input.keyword?.trim()) {
      return formatToolResult({
        error: `mode="search" requires a keyword (e.g. "质押", "减持", "增持", "回购", "股权激励")`,
      });
    }

    // Resolve orgId
    const resolved = await resolveOrgId(code);
    if (!resolved) {
      return formatToolResult({
        error: `Cannot resolve orgId for stock code "${code}". The stock may be delisted or not on A-share exchanges.`,
      });
    }

    const { orgId, name, column } = resolved;

    const category = input.mode === 'filings' ? (CATEGORY_CODES[input.report_type!] ?? '') : '';
    const keyword  = input.mode === 'search'  ? (input.keyword?.trim() ?? '')              : '';

    logger.info(`[CNINFO] Querying: ${name} (${code}) mode=${input.mode} category=${category} keyword=${keyword}`);

    const { total, items } = await queryAnnouncements({
      code, orgId, column, category, keyword,
      dateStart, dateEnd,
      pageSize: Math.min(input.page_size, 50),
      pageNum:  1,
    });

    const announcements = parseAnnouncements(items);

    let pledgeSignal:      ReturnType<typeof extractPledgeSignal>      | undefined;
    let insiderSellSignal: ReturnType<typeof extractInsiderSellSignal> | undefined;
    let insiderBuySignal:  ReturnType<typeof extractInsiderBuySignal>  | undefined;

    if (input.mode === 'search') {
      const kw = (input.keyword ?? '').trim();
      if (kw === '质押') pledgeSignal      = extractPledgeSignal(announcements);
      if (kw === '减持') insiderSellSignal = extractInsiderSellSignal(announcements);
      if (kw === '增持') insiderBuySignal  = extractInsiderBuySignal(announcements);
    }

    const { text, structured } = formatOutput({
      code, name,
      mode:       input.mode,
      keyword:    keyword || '',
      reportType: input.report_type ?? '',
      dateStart, dateEnd, total, announcements,
      pledgeSignal, insiderSellSignal, insiderBuySignal,
    });

    logger.info(`[CNINFO] ${code} mode=${input.mode} total=${total} returned=${announcements.length}`);
    return formatToolResult({ text, ...structured });
  },
});
