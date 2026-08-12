/**
 * read_decision — read a persisted agent decision by scope + key + date.
 *
 * Orchestrators call this instead of read_file + JSON.parse.
 * Returns null (not an error) when the file doesn't exist — caller decides
 * how to handle the missing case.
 *
 * list_decisions — scan all decisions for a scope in a date range.
 * Used by reflect_and_learn and skip-review calibration.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { ScopeSchema, SCOPE_SCHEMAS, type Scope } from './schemas.js';

const DECISIONS_BASE = join(process.cwd(), '.finclaw', 'scratchpad', 'decisions');

function decisionsDir(scope: Scope): string {
  return join(DECISIONS_BASE, scope);
}

// ── read_decision ──────────────────────────────────────────────────────────────

export const READ_DECISION_DESCRIPTION = `
Read a persisted agent decision by scope, key, and date.

Returns the schema-validated decision payload, or null if no decision was written
for that scope/key/date combination. Orchestrators use this instead of read_file +
JSON.parse — schema is re-validated on read so stale files with wrong shapes fail fast.

## Scopes
- position_review:   key = stock code, written by position-reviewer
- intraday_catalyst: key = stock code, written by intraday-catalyst-check
`.trim();

export const readDecisionTool = new DynamicStructuredTool({
  name: 'read_decision',
  description: 'Read a persisted agent decision by scope/key/date. Returns null if not found.',
  schema: z.object({
    scope: ScopeSchema,
    key:   z.string().describe('Stock code or other identifier used when the decision was emitted'),
    date:  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date in YYYY-MM-DD format'),
  }),

  func: async ({ scope, key, date }) => {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const path = join(decisionsDir(scope), `${safeKey}-${date}.json`);

    if (!existsSync(path)) {
      return formatToolResult({ found: false, scope, key, date, decision: null });
    }

    try {
      const raw = JSON.parse(readFileSync(path, 'utf-8'));
      // Re-validate on read to catch stale files with outdated schemas
      const schema = SCOPE_SCHEMAS[scope];
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return formatToolResult({
          found: true,
          scope, key, date,
          decision: null,
          error: `File exists but schema validation failed: ${parsed.error.message}`,
        });
      }
      return formatToolResult({ found: true, scope, key, date, decision: parsed.data });
    } catch (err) {
      return formatToolResult({
        found: true,
        scope, key, date,
        decision: null,
        error: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  },
});

// ── list_decisions ─────────────────────────────────────────────────────────────

export const LIST_DECISIONS_DESCRIPTION = `
List all persisted decisions for a scope within a date range.

Returns an array of {key, date, path, summary} entries. Used by reflect_and_learn
and skip-review calibration to scan today's (or this week's) decisions without
re-running the agents that produced them.
`.trim();

export const listDecisionsTool = new DynamicStructuredTool({
  name: 'list_decisions',
  description: 'List persisted decisions for a scope within a date range. Used by calibration and reflect_and_learn.',
  schema: z.object({
    scope:      ScopeSchema,
    date_from:  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Start date inclusive, YYYY-MM-DD'),
    date_to:    z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('End date inclusive, YYYY-MM-DD'),
  }),

  func: async ({ scope, date_from, date_to }) => {
    const dir = decisionsDir(scope);
    if (!existsSync(dir)) {
      return formatToolResult({ scope, date_from, date_to, count: 0, decisions: [] });
    }

    const files = readdirSync(dir).filter(f => f.endsWith('.json'));
    const results: Array<{ key: string; date: string; path: string; raw: unknown }> = [];

    for (const file of files) {
      // Filename pattern: {key}-{YYYY-MM-DD}.json
      const match = file.match(/^(.+)-(\d{4}-\d{2}-\d{2})\.json$/);
      if (!match) continue;
      const [, key, date] = match;
      if (date < date_from || date > date_to) continue;

      try {
        const raw = JSON.parse(readFileSync(join(dir, file), 'utf-8'));
        results.push({ key, date, path: join(dir, file), raw });
      } catch {
        // skip unparseable files
      }
    }

    results.sort((a, b) => a.date.localeCompare(b.date));

    return formatToolResult({
      scope, date_from, date_to,
      count: results.length,
      decisions: results.map(r => ({
        key:  r.key,
        date: r.date,
        path: r.path,
        // Include safe top-level fields for scanning without full parse
        verdict:    (r.raw as Record<string, unknown>)['verdict'] ?? null,
        severity:   (r.raw as Record<string, unknown>)['severity'] ?? null,
        recommendation_hint: (r.raw as Record<string, unknown>)['recommendation_hint'] ?? null,
        generated_at: (r.raw as Record<string, unknown>)['generated_at'] ?? null,
      })),
    });
  },
});
