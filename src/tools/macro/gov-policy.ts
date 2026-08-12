/**
 * 中国政府网 (gov.cn) policy crawler.
 *
 * Fetches the latest policy documents and interpretations from https://www.gov.cn/zhengce/
 * The State Council policy channel is the authoritative source for all central-government
 * policy directives — editorial choices (which sectors appear, what language is used) are
 * direct signals of regulatory priority and investment tailwinds/headwinds.
 *
 * No API key required. In-memory cache with 6-hour TTL.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';
import { readCache, writeCache, type CacheEntry } from '../fetch/cache.js';

const GOV_BASE = 'https://www.gov.cn';
const INDEX_URL = 'https://www.gov.cn/zhengce/';
const CACHE_TTL_MS = 6 * 60 * 60 * 1_000; // 6 hours

const HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Cache-Control': 'no-cache',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

// ── In-memory cache ────────────────────────────────────────────────────────────

interface PolicyItem {
  title: string;
  url: string;
  date: string;
  content?: string;
}

interface PolicyIndex {
  crawled_at: string;
  latest_policies: PolicyItem[];
  interpretations: PolicyItem[];
}

const indexCache = new Map<string, CacheEntry<PolicyIndex>>();
const detailCache = new Map<string, CacheEntry<string>>();

// ── HTML helpers ───────────────────────────────────────────────────────────────

function normalizeUrl(url: string): string {
  url = url.replace('gov.cn./', 'gov.cn/');
  if (url.startsWith('http://')) url = 'https://' + url.slice(7);
  return url;
}

/** Fetch HTML, returns null on failure. */
async function fetchHtml(url: string, timeoutMs = 12_000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      logger.warn(`[GovPolicy] HTTP ${res.status} for ${url}`);
      return null;
    }
    const buf = await res.arrayBuffer();
    // gov.cn pages are GBK-encoded; TextDecoder handles it gracefully
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch {
      return new TextDecoder('utf-8').decode(buf);
    }
  } catch (e) {
    logger.warn(`[GovPolicy] fetch error for ${url}: ${e}`);
    return null;
  }
}

/** Strip HTML tags and collapse whitespace. */
function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Extract text from within first matching tag/attribute selector (regex-based, no DOM). */
function extractBlock(html: string, patterns: RegExp[]): string {
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return stripTags(m[1]).slice(0, 4000);
  }
  return '';
}

// ── Index crawl ────────────────────────────────────────────────────────────────

async function crawlIndex(): Promise<PolicyIndex> {
  const cached = readCache(indexCache, 'index');
  if (cached) return cached.value;

  const html = await fetchHtml(INDEX_URL, 15_000);
  if (!html) throw new Error('Failed to fetch gov.cn/zhengce/ index');

  const latestPolicies: PolicyItem[] = [];
  const interpretations: PolicyItem[] = [];

  // ---- Latest policies: <li> elements with links matching content_* ----
  const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let liMatch: RegExpExecArray | null;
  const seenUrls = new Set<string>();

  while ((liMatch = liRegex.exec(html)) !== null) {
    const liHtml = liMatch[1];
    const aMatch = liHtml.match(/<a[^>]+href="([^"]*content_[^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!aMatch) continue;

    const href = aMatch[1];
    const rawUrl = href.startsWith('http') ? href : GOV_BASE + href;
    const url = normalizeUrl(rawUrl);
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);

    const title = stripTags(aMatch[2]);
    // Extract date: look for YYYY-MM-DD pattern in the <li>
    const dateMatch = liHtml.match(/(\d{4}-\d{2}-\d{2})/);
    const date = dateMatch?.[1] ?? '';

    if (title) latestPolicies.push({ title, url, date });
  }

  // ---- Interpretations: <h5> elements ----
  const h5Regex = /<h5[^>]*>([\s\S]*?)<\/h5>/gi;
  let h5Match: RegExpExecArray | null;
  const seenTitles = new Set<string>();

  while ((h5Match = h5Regex.exec(html)) !== null) {
    const h5Html = h5Match[1];
    const aMatch = h5Html.match(/<a[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!aMatch) continue;

    const title = stripTags(aMatch[2]);
    if (!title || seenTitles.has(title)) continue;
    seenTitles.add(title);

    const href = aMatch[1];
    let url: string;
    if (href.startsWith('http')) {
      url = normalizeUrl(href);
    } else if (href.startsWith('/')) {
      url = GOV_BASE + href;
    } else {
      url = GOV_BASE + '/zhengce/' + href;
    }
    interpretations.push({ title, url, date: '' });
  }

  const result: PolicyIndex = {
    crawled_at: new Date().toISOString(),
    latest_policies: latestPolicies,
    interpretations,
  };

  writeCache(indexCache, 'index', result, CACHE_TTL_MS);
  return result;
}

// ── Detail crawl ───────────────────────────────────────────────────────────────

async function crawlDetail(url: string): Promise<string> {
  url = normalizeUrl(url);
  const cached = readCache(detailCache, url);
  if (cached) return cached.value;

  const html = await fetchHtml(url);
  if (!html) return '';

  const content = extractBlock(html, [
    /id="UCAP-CONTENT"[^>]*>([\s\S]*?)<\/div>/i,
    /class="article-content"[^>]*>([\s\S]*?)<\/div>/i,
    /class="[^"]*\bcontent\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    /id="content"[^>]*>([\s\S]*?)<\/div>/i,
    /<article[^>]*>([\s\S]*?)<\/article>/i,
  ]);

  writeCache(detailCache, url, content, CACHE_TTL_MS);
  return content;
}

// ── Date filtering ─────────────────────────────────────────────────────────────

function filterByDays(items: PolicyItem[], daysBack: number): PolicyItem[] {
  if (daysBack <= 0) return items;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - daysBack);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  return items.filter((p) => !p.date || p.date >= cutoffStr);
}

function keywordMatch(items: PolicyItem[], keyword: string): PolicyItem[] {
  if (!keyword) return items;
  const kw = keyword.toLowerCase();
  return items.filter(
    (p) =>
      p.title.toLowerCase().includes(kw) ||
      (p.content ?? '').toLowerCase().includes(kw),
  );
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const govPolicyTool = new DynamicStructuredTool({
  name: 'get_gov_policy',
  description:
    'Fetch the latest policy documents from China\'s State Council (gov.cn/zhengce/). Returns titles, dates, URLs, and optionally full text. Use this to identify government policy priorities, sector tailwinds/headwinds, and regulatory direction.',
  schema: z.object({
    mode: z
      .enum(['index', 'detail', 'search'])
      .default('index')
      .describe(
        'index = list titles+dates only (fast); detail = include full text for each policy; search = filter by keyword then fetch content',
      ),
    days_back: z
      .number()
      .int()
      .min(0)
      .max(90)
      .default(14)
      .describe('Only return policies published within this many days (0 = no filter, default 14)'),
    keyword: z
      .string()
      .optional()
      .describe(
        'Optional keyword filter (Chinese or English). Applied to title and content. Use for mode=search.',
      ),
    include_interpretations: z
      .boolean()
      .default(false)
      .describe('Also return 政策解读 (policy interpretation) links from the index page'),
    max_items: z
      .number()
      .int()
      .min(1)
      .max(30)
      .default(15)
      .describe('Maximum number of policy items to return (default 15)'),
  }),
  func: async ({ mode, days_back, keyword, include_interpretations, max_items }) => {
    try {
      const index = await crawlIndex();

      let policies = filterByDays(index.latest_policies, days_back ?? 14);
      if (keyword) policies = keywordMatch(policies, keyword);
      policies = policies.slice(0, max_items ?? 15);

      if (mode === 'detail' || mode === 'search') {
        // Fetch full text in parallel (up to 5 concurrent)
        const batchSize = 5;
        for (let i = 0; i < policies.length; i += batchSize) {
          const batch = policies.slice(i, i + batchSize);
          await Promise.all(
            batch.map(async (p) => {
              p.content = await crawlDetail(p.url);
            }),
          );
        }
        // If search mode, re-apply keyword filter on content
        if (mode === 'search' && keyword) {
          policies = keywordMatch(policies, keyword);
        }
      }

      // Build output
      let text = `## 国务院政策文件 (gov.cn) — ${index.crawled_at.slice(0, 10)}\n\n`;
      text += `共 ${policies.length} 篇政策文件`;
      if (days_back) text += `（最近 ${days_back} 天）`;
      if (keyword) text += `，关键词筛选: "${keyword}"`;
      text += '\n\n';

      for (const p of policies) {
        text += `### ${p.title}\n`;
        text += `日期: ${p.date || '(未知)'} | URL: ${p.url}\n`;
        if (p.content) {
          text += `\n${p.content.slice(0, 800)}\n`;
          if (p.content.length > 800) text += `...[正文已截断, 共 ${p.content.length} 字]\n`;
        }
        text += '\n';
      }

      if (include_interpretations && index.interpretations.length > 0) {
        text += `\n## 政策解读\n\n`;
        for (const interp of index.interpretations.slice(0, 10)) {
          text += `- [${interp.title}](${interp.url})\n`;
        }
      }

      return formatToolResult({
        text,
        crawled_at: index.crawled_at,
        total: policies.length,
        policies: policies.map((p) => ({
          title: p.title,
          date: p.date,
          url: p.url,
          content_preview: p.content ? p.content.slice(0, 200) : undefined,
        })),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error(`[GovPolicy] error: ${msg}`);
      return formatToolResult({ error: msg, text: `政策抓取失败: ${msg}` });
    }
  },
});

// ── Description for system prompt ─────────────────────────────────────────────

export const GOV_POLICY_DESCRIPTION = `
## get_gov_policy

Fetches the latest policy documents from China's State Council website (gov.cn/zhengce/).

**When to use:**
- Before stock selection or trading research for A-share/HK/CN ADR stocks
- When assessing whether a sector has government tailwinds or headwinds
- When user asks about "政策" (policy), "国务院" (State Council), "监管方向", or regulatory changes
- To cross-check whether a company's sector is explicitly mentioned in recent government directives
- After market close to build macro context for next day's session

**Signal interpretation:**
- "大力发展" / "加快推进" / "重点支持" → sector TAILWIND (buy signal context)
- "规范" / "整顿" / "严格管控" / "防范风险" → sector HEADWIND (regulatory pressure)
- "试点" / "探索" / "研究制定" → early-stage support (not yet priced in)
- "纳入规划" / "列入重点" → medium-term tailwind
- Policy appears in both 最新政策 AND 政策解读 → high-priority directive, market likely repricing

**Parameters:**
- \`mode\`: \`index\` (titles + dates only, fast) | \`detail\` (full text, slower) | \`search\` (keyword filter then fetch)
- \`days_back\`: Filter to last N days (default 14, 0 = no filter)
- \`keyword\`: Chinese keyword to filter by (e.g. "半导体", "新能源", "人工智能", "房地产")
- \`include_interpretations\`: Also return 政策解读 links (default false)
- \`max_items\`: Max items to return (default 15, max 30)

**Sector → keyword mapping (examples):**
- Semiconductors: "半导体" or "芯片" or "集成电路"
- AI/tech: "人工智能" or "数字经济"
- Clean energy: "新能源" or "光伏" or "风电"
- Property: "房地产" or "楼市"
- Healthcare: "医疗" or "医保"
- Defense: "国防" or "军工"
- Auto: "汽车" or "新能源汽车"

**Returns:** Policy titles, dates, URLs, and (in detail/search mode) full text excerpts.

**Note:** No API key required. Results cached for 6 hours. Source: www.gov.cn/zhengce/
`.trim();
