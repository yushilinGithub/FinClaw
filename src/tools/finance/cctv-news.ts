/**
 * CCTV 新闻联播 transcript fetcher.
 *
 * Fetches the full text transcripts of 新闻联播 (CCTV Evening News) episodes.
 * 新闻联播 is the primary official state broadcast — editorial choices about which
 * sectors, policies, and companies to feature are direct signals of government priority.
 *
 * Source: https://tv.cctv.com/lm/xwlb/day/{YYYYMMDD}.shtml (episode list)
 *         Individual article pages linked from the episode list.
 * No API key required.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const CCTV_BASE = 'https://tv.cctv.com/lm/xwlb/day';

const HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Cache-Control': 'no-cache',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Referer': 'https://tv.cctv.com/',
};

/** Format Date as YYYYMMDD */
function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/** Extract article URLs from the episode list page HTML. */
function extractArticleUrls(html: string): string[] {
  const urls: string[] = [];
  // Match href values inside <li> elements — the episode list is a <ul> of article links
  const liRegex = /<li[^>]*>[\s\S]*?<a\s+href="(https?:\/\/[^"]+)"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRegex.exec(html)) !== null) {
    const url = m[1];
    // Only include links that look like article pages (contain /v/ or /special/ path segments)
    if (url.includes('tv.cctv.com') && !url.includes('/lm/xwlb/')) {
      urls.push(url);
    }
  }
  return urls;
}

/** Extract title and content from an individual article page. */
function extractArticleContent(html: string): { title: string; content: string } | null {
  // Title: try <h3>, then class="tit"
  let title = '';
  const h3Match = html.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
  if (h3Match) {
    title = h3Match[1].replace(/<[^>]+>/g, '').replace(/\[视频\]/g, '').trim();
  } else {
    const titMatch = html.match(/class="tit"[^>]*>([\s\S]*?)<\/[^>]+>/i);
    if (titMatch) title = titMatch[1].replace(/<[^>]+>/g, '').trim();
  }

  // Content: try class="cnt_bd", then class="content_area"
  let content = '';
  const cntMatch = html.match(/class="cnt_bd"[^>]*>([\s\S]*?)<\/div>/i);
  if (cntMatch) {
    content = cntMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  } else {
    const areaMatch = html.match(/class="content_area"[^>]*>([\s\S]*?)<\/div>/i);
    if (areaMatch) {
      content = areaMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // Strip common prefixes
  content = content
    .replace(/^央视网消息[（(]新闻联播[）)][：:]?\s*/u, '')
    .replace(/^[（(]新闻联播[）)][：:]?\s*/u, '')
    .trim();

  if (!title && !content) return null;
  return { title, content };
}

/** Fetch HTML with timeout. Returns null on failure. */
async function fetchHtml(url: string, timeoutMs = 10_000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      logger.warn(`[CctvNews] HTTP ${res.status} for ${url}`);
      return null;
    }
    return await res.text();
  } catch (e) {
    logger.warn(`[CctvNews] fetch error for ${url}: ${e}`);
    return null;
  }
}

interface NewsItem {
  date: string;
  title: string;
  content: string;
}

/** Fetch all 新闻联播 articles for a single date (YYYYMMDD). */
async function fetchDayNews(dateStr: string): Promise<NewsItem[]> {
  const listUrl = `${CCTV_BASE}/${dateStr}.shtml`;
  logger.info(`[CctvNews] fetching episode list: ${listUrl}`);

  const listHtml = await fetchHtml(listUrl);
  if (!listHtml) return [];

  const articleUrls = extractArticleUrls(listHtml);
  if (articleUrls.length === 0) {
    logger.warn(`[CctvNews] no article URLs found for ${dateStr}`);
    return [];
  }

  logger.info(`[CctvNews] found ${articleUrls.length} articles for ${dateStr}`);

  // Fetch articles in parallel (limit concurrency to 5)
  const results: NewsItem[] = [];
  const batchSize = 5;
  for (let i = 0; i < articleUrls.length; i += batchSize) {
    const batch = articleUrls.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      batch.map(async (url) => {
        const html = await fetchHtml(url, 8_000);
        if (!html) return null;
        return extractArticleContent(html);
      })
    );
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value) {
        results.push({ date: dateStr, title: r.value.title, content: r.value.content });
      }
    }
  }

  return results;
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const cctvNewsTool = new DynamicStructuredTool({
  name: 'cctv_news',
  description: 'Fetch CCTV 新闻联播 (Evening News) transcripts for recent days. Returns titles and full text content of each news segment. Use this to identify which sectors, companies, and policies the Chinese government is prioritizing.',
  schema: z.object({
    days: z.number().int().min(1).max(14).default(7).describe(
      'Number of past days to fetch (1–14, default 7). Fetches from today going back.'
    ),
  }),
  func: async ({ days }) => {
    const today = new Date();
    const allItems: NewsItem[] = [];

    // Build date list (today going back)
    const dates: string[] = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      dates.push(fmtDate(d));
    }

    // Fetch each day sequentially to avoid hammering the server
    for (const dateStr of dates) {
      const items = await fetchDayNews(dateStr);
      allItems.push(...items);
    }

    if (allItems.length === 0) {
      return formatToolResult({
        text: '新闻联播: no data retrieved. The site may be temporarily unavailable.',
        items: [],
      });
    }

    // Build text output grouped by date
    const byDate = new Map<string, NewsItem[]>();
    for (const item of allItems) {
      if (!byDate.has(item.date)) byDate.set(item.date, []);
      byDate.get(item.date)!.push(item);
    }

    let text = `## 新闻联播 Transcripts (last ${days} days, ${allItems.length} segments)\n\n`;
    for (const [date, items] of [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
      text += `### ${date}\n`;
      for (const item of items) {
        text += `**${item.title}**\n${item.content}\n\n`;
      }
    }

    return formatToolResult({ text, items: allItems, total: allItems.length });
  },
});

export const CCTV_NEWS_DESCRIPTION = `
## cctv_news

Fetches CCTV 新闻联播 (China Central Television Evening News) transcripts for recent days.

**When to use:**
- In the policy intelligence phase before market scanning
- To identify which sectors, technologies, or companies the Chinese government is prioritizing
- To detect state leader visits to specific companies (limit-up catalyst signals)
- To spot emerging policy themes before they are fully priced in by the market

**Signal interpretation:**
- Sectors/technologies mentioned multiple days running → strong sustained policy support
- State leader visits a specific company or factory → potential limit-up catalyst next trading day
- "大力发展" / "重点支持" / "优先推进" → sector tailwind
- "规范整顿" / "严格管控" → sector under regulatory pressure
- "纳入规划" / "试点" → early-stage policy support (ahead of broader market recognition)
- Multiple consecutive episodes on same theme → elevated priority, not a one-off mention

**Parameters:**
- \`days\`: Number of past days to fetch (1–14, default 7)

**Returns:** Full transcript text of each news segment, grouped by date.

**Note:** No API key required. Source: tv.cctv.com public pages.
`.trim();
