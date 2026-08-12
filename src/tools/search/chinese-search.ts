/**
 * Chinese web search — hits Weibo's internal article search infrastructure, no API key needed:
 *   chinese_web_search — Chinese web articles (article/third)
 */
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { logger } from '../../utils/logger.js';

// ─── Shared request helper ────────────────────────────────────────────────────

async function httpRequest(
  method: 'GET' | 'POST',
  url: string,
  params: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    if (method === 'POST') {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
    } else {
      const qs = new URLSearchParams(
        Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
      );
      res = await fetch(`${url}?${qs}`, { signal: controller.signal });
    }
    if (!res.ok) {
      logger.error(`[chinese-search] HTTP ${res.status} ${url}`);
      return null;
    }
    return res.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`[chinese-search] request error ${url}: ${msg}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Timestamp formatter ──────────────────────────────────────────────────────

function formatTimestamp(ts: string): string {
  if (!ts) return '';
  try {
    let n = Number(ts);
    if (n > 1e10) n = n / 1000; // ms → s
    const d = new Date(n * 1000);
    return d.toISOString().replace('T', ' ').slice(0, 19);
  } catch {
    return ts;
  }
}

// ─── Chinese web search ───────────────────────────────────────────────────────

const CHINESE_WEB_URL = 'http://i.search.weibo.com/search/article/third.json';

interface WebArticle {
  title: string;
  mainText: string;
  url: string;
  time: string;
}

async function fetchChineseWebArticles(query: string): Promise<WebArticle[]> {
  const text = await httpRequest('GET', CHINESE_WEB_URL, {
    query,
    sid: 'i_us_enhance',
  });
  if (!text) return [];

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    logger.error(`[chinese_web_search] JSON parse failed for query: ${query}`);
    return [];
  }

  const rawResult = ((data.data as Record<string, unknown>)?.sp as Record<string, unknown>)?.result;
  const resultList = Array.isArray(rawResult) ? (rawResult as Record<string, unknown>[]) : [];

  return resultList.flatMap((item) => {
    const title = String(item.title ?? '').trim();
    const mainText = String(item.mainText ?? '').trim();
    if (!title && !mainText) return [];
    return [{
      title,
      mainText,
      url: String(item.url ?? '').trim(),
      time: formatTimestamp(String(item.doc_rank ?? '')),
    }];
  });
}

export const CHINESE_WEB_SEARCH_DESCRIPTION = `
Search Chinese web articles, news, and reports (via Weibo article search).
**Primary tool for any news query about Chinese or HK stocks** — returns full article text, not just headlines.

## When to Use
- **Stock news queries**: "平安银行最新消息", "腾讯近期新闻", "NVDA在中国的最新动态"
- Chinese-language news, industry reports, or official announcements
- Research on Chinese companies, markets, regulations, or events
- When you need article-style content rather than social posts

## When NOT to Use
- English-language queries (use web_search instead)
- Structured financial data like price/P&L/balance sheet (use get_sina_stock_info instead)
- Social media opinions/comments (use web_search instead)

## Notes
- Accepts multiple queries for parallel search — use this when a query has multiple angles (e.g. ["平安银行业绩", "平安银行股价下跌原因"])
- Each query should be in Chinese for best results
- Returns full article mainText — no need to re-fetch URLs with web_fetch
`.trim();

export const chineseWebSearchTool = new DynamicStructuredTool({
  name: 'chinese_web_search',
  description: CHINESE_WEB_SEARCH_DESCRIPTION,
  schema: z.object({
    // Truncation is enforced inside func() instead of via z.preprocess, because
    // LangChain's tool-schema serializer (Zod 4 → JSON Schema) throws on
    // preprocess. The schema stays simple; the agent can pass any number of
    // queries, the func silently caps at 10.
    queries: z.array(z.string()).min(1)
      .describe('List of Chinese search queries (1–10; over 10 is truncated).'),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(5)
      .describe('Max articles to return per query'),
  }),
  func: async ({ queries, max_results }) => {
    const safeQueries = queries.slice(0, 10);
    const allResults = await Promise.all(safeQueries.map(fetchChineseWebArticles));

    let out = '网页搜索结果:\n\n';
    let total = 0;

    for (const [i, results] of allResults.entries()) {
      const query = safeQueries[i];
      if (!results.length) {
        out += `查询 '${query}' 未找到相关结果。\n\n`;
        continue;
      }
      out += `=== 查询: ${query} ===\n找到 ${Math.min(results.length, max_results)} 条结果\n\n`;
      for (const [j, r] of results.slice(0, max_results).entries()) {
        total++;
        out += `--- 结果 ${j + 1} ---\n`;
        if (r.mainText) {
          const preview = r.mainText.length > 600 ? r.mainText.slice(0, 600) + '…' : r.mainText;
          out += `正文: ${preview}\n`;
        }
        if (r.url) out += `来源: ${r.url}\n`;
        if (r.time) out += `发布时间: ${r.time}\n`;
        out += '\n' + '-'.repeat(40) + '\n\n';
      }
      out += '\n';
    }

    if (total === 0) return '没有找到任何搜索结果。请尝试使用不同的搜索词。';
    logger.info(`[chinese_web_search] returned ${total} articles for ${queries.length} queries`);
    return out;
  },
});
