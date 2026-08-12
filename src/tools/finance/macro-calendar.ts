/**
 * Macro economic event calendar — 华尔街见闻 (Wall Street CN).
 *
 * Returns upcoming/recent high-importance macro events: PMI releases, GDP announcements,
 * PBOC decisions, Fed meetings, trade data, CPI/PPI, etc.
 *
 * Source: https://wallstreetcn.com/calendar
 * API: https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas
 * No API key required.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';

const WSCN_API = 'https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas';

/** Importance level mapping from API integer to label. */
function importanceLabel(v: number | null | undefined): string {
  if (v == null) return 'low';
  if (v >= 3) return 'HIGH';
  if (v >= 2) return 'medium';
  return 'low';
}

/** Format unix timestamp (seconds) to China local time string. */
function fmtTimestamp(ts: number | null | undefined): string {
  if (!ts) return '--';
  const d = new Date(ts * 1000);
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

interface MacroEvent {
  datetime: string;
  country: string;
  event: string;
  importance: string;
  forecast: string | null;
  previous: string | null;
  actual: string | null;
}

interface WscnItem {
  public_date?: number;
  country?: string;
  title?: string;
  importance?: number;
  actual?: string | number | null;
  forecast?: string | number | null;
  previous?: string | number | null;
  revised?: string | number | null;
}

/** Fetch events for a single day (unix start + end timestamps). */
async function fetchDayEvents(startTs: number, endTs: number): Promise<WscnItem[]> {
  const params = new URLSearchParams({
    start: String(startTs),
    end: String(endTs),
  });
  const url = `${WSCN_API}?${params}`;
  logger.info(`[MacroCalendar] GET ${url}`);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Referer': 'https://wallstreetcn.com/',
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      logger.warn(`[MacroCalendar] HTTP ${res.status}`);
      return [];
    }
    const body = await res.json() as { data?: { items?: WscnItem[] } };
    return body?.data?.items ?? [];
  } catch (e) {
    logger.warn(`[MacroCalendar] fetch error: ${e}`);
    return [];
  }
}

// ── Tool definition ────────────────────────────────────────────────────────────

export const macroCalendarTool = new DynamicStructuredTool({
  name: 'macro_calendar',
  description: 'Fetch upcoming macro economic events from 华尔街见闻 calendar. Returns PMI, GDP, CPI, PBOC, Fed, and other high-importance events with dates, forecasts, and prior values.',
  schema: z.object({
    days_ahead: z.number().int().min(0).max(14).default(7).describe(
      'How many days ahead to fetch events (0 = today only, default 7)'
    ),
    days_back: z.number().int().min(0).max(7).default(1).describe(
      'How many days back to include recent past events with actual values (default 1)'
    ),
    importance_min: z.enum(['low', 'medium', 'HIGH']).default('medium').describe(
      'Minimum importance level to include (default: medium — filters out noise)'
    ),
  }),
  func: async ({ days_ahead, days_back, importance_min }) => {
    const now = new Date();
    const importanceThreshold = importance_min === 'HIGH' ? 3 : importance_min === 'medium' ? 2 : 1;

    // Build day-by-day requests spanning days_back..days_ahead
    const totalDays = days_back + days_ahead + 1;
    const startDay = new Date(now);
    startDay.setDate(now.getDate() - days_back);
    startDay.setHours(0, 0, 0, 0);

    const allItems: MacroEvent[] = [];

    for (let i = 0; i < totalDays; i++) {
      const dayStart = new Date(startDay);
      dayStart.setDate(startDay.getDate() + i);
      const dayEnd = new Date(dayStart);
      dayEnd.setHours(23, 59, 59, 999);

      const startTs = Math.floor(dayStart.getTime() / 1000);
      const endTs = Math.floor(dayEnd.getTime() / 1000);

      const items = await fetchDayEvents(startTs, endTs);

      for (const item of items) {
        const imp = item.importance ?? 0;
        if (imp < importanceThreshold) continue;

        // Use revised value as previous if available
        const prev = item.revised ?? item.previous;

        allItems.push({
          datetime: fmtTimestamp(item.public_date ?? null),
          country: item.country ?? '--',
          event: item.title ?? '--',
          importance: importanceLabel(item.importance),
          forecast: item.forecast != null ? String(item.forecast) : null,
          previous: prev != null ? String(prev) : null,
          actual: item.actual != null ? String(item.actual) : null,
        });
      }
    }

    if (allItems.length === 0) {
      return formatToolResult({
        text: `Macro calendar: no events found (importance ≥ ${importance_min}) for the requested window.`,
        events: [],
      });
    }

    let text = `## Macro Calendar (−${days_back}d to +${days_ahead}d, importance ≥ ${importance_min})\n\n`;
    text += '| Date/Time (CST) | Country | Event | Importance | Forecast | Previous | Actual |\n';
    text += '|---|---|---|---|---|---|---|\n';

    for (const e of allItems) {
      const actual = e.actual ? `**${e.actual}**` : '—';
      const forecast = e.forecast ?? '—';
      const previous = e.previous ?? '—';
      const imp = e.importance === 'HIGH' ? '⚠ HIGH' : e.importance;
      text += `| ${e.datetime} | ${e.country} | ${e.event} | ${imp} | ${forecast} | ${previous} | ${actual} |\n`;
    }

    // Flag high-importance upcoming events (no actual yet)
    const upcoming = allItems.filter(e => e.importance === 'HIGH' && !e.actual);
    if (upcoming.length > 0) {
      text += '\n### ⚠ High-Importance Upcoming Events (avoid new positions 2 days before)\n';
      for (const e of upcoming) {
        text += `- **${e.event}** (${e.country}) — ${e.datetime}`;
        if (e.forecast) text += ` | forecast: ${e.forecast}`;
        if (e.previous) text += ` | prev: ${e.previous}`;
        text += '\n';
      }
    }

    return formatToolResult({ text, events: allItems, upcoming_high: upcoming });
  },
});

export const MACRO_CALENDAR_DESCRIPTION = `
## macro_calendar

Fetches upcoming and recent macro economic events from 华尔街见闻 (Wall Street CN) calendar.

**When to use:**
- At the start of every market scan session to identify risk windows
- Before recommending new stock positions — avoid initiating near high-importance events
- To understand the macro release context (will PMI beat or miss? What's the Fed doing?)

**What it returns:**
- PMI (manufacturing + services, NBS and Caixin)
- GDP, CPI, PPI, trade balance, industrial production
- PBOC decisions (MLF, LPR, RRR changes)
- Fed meeting dates and rate decisions
- Other global macro events relevant to China's markets

**Risk window rule:** Do not initiate new positions 2 trading days before HIGH-importance events.
After a HIGH-importance event where actual beats forecast → the relevant sector typically has
a 1–3 day rally window (e.g., PMI beat → materials/industrials rally).

**Parameters:**
- \`days_ahead\`: Days forward to scan (default 7)
- \`days_back\`: Days backward to include recent actuals (default 1)
- \`importance_min\`: Filter threshold — use "HIGH" to see only market-moving events

**Returns:** Table of events with forecast vs. previous vs. actual values.
Flags upcoming HIGH-importance events as risk windows.

**Note:** No API key required. Source: wallstreetcn.com public calendar API.
`.trim();
