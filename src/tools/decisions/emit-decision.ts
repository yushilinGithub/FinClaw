/**
 * emit_decision — generalised schema-validated decision persister.
 *
 * Design rationale (mirrors emit_verdict, extended to multiple scopes):
 *   - Agent calls this tool with typed fields; Zod validates the schema.
 *   - On validation success, writes to .finclaw/scratchpad/decisions/{scope}/{key}-{date}.json.
 *   - Orchestrators call read_decision() instead of parsing agent text — no regex, no JSON fences.
 *   - Validation errors return a precise field-level message so the agent can retry.
 *
 * Scopes:
 *   position_review   — emitted by position-reviewer agent
 *   intraday_catalyst — emitted by intraday-catalyst-check skill
 *
 * Adding a scope: see src/tools/decisions/schemas.ts instructions.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { logger } from '../../utils/logger.js';
import { ScopeSchema, SCOPE_SCHEMAS, type Scope } from './schemas.js';

const DECISIONS_BASE = join(process.cwd(), '.finclaw', 'scratchpad', 'decisions');

function decisionsPath(scope: Scope, key: string, date: string): string {
  const dir = join(DECISIONS_BASE, scope);
  mkdirSync(dir, { recursive: true });
  // Sanitise key: only alphanumeric, dash, underscore
  const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(dir, `${safeKey}-${date}.json`);
}

export const EMIT_DECISION_DESCRIPTION = `
Persist a structured agent decision to .finclaw/scratchpad/decisions/{scope}/{key}-{date}.json.

## When to Use
- position-reviewer: call at the end of every run instead of writing a JSON block in the response
- intraday-catalyst-check: call instead of outputting the "## Catalyst Verdict" markdown block

## Why
- Zod validates every field — a missing or wrong-type field returns a precise error immediately
- Orchestrators read the file directly; they never regex-parse assistant text
- Enables replaying, auditing, and calibrating past decisions without re-running agents

## Payload field
Pass the full structured decision as the \`payload\` object. The schema is validated
per scope — invalid fields fail with a message telling you exactly which field is wrong.

## Scope → schema
- position_review:   verdict, catalyst_status, reason, new_stop_suggestion, stop_rationale,
                     lock_in_flag, add_shares_suggestion, add_price_estimate, add_rationale, trigger
- intraday_catalyst: direction, magnitude, catalyst_found, severity, type, summary,
                     recommendation_hint, sources[], recency_minutes
`.trim();

export const emitDecisionTool = new DynamicStructuredTool({
  name: 'emit_decision',
  description: 'Persist a schema-validated agent decision. Replacement for free-form JSON output in position-reviewer and intraday-catalyst-check.',
  schema: z.object({
    scope: ScopeSchema.describe(
      'Decision category: "position_review" | "intraday_catalyst"'
    ),
    key: z.string().describe(
      'Unique identifier for this decision, e.g. the stock code "600519"'
    ),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(
      'Date in YYYY-MM-DD format (today\'s date)'
    ),
    payload: z.record(z.string(), z.unknown()).describe(
      'The full decision object. Schema is validated per scope — see tool description for required fields.'
    ),
  }),

  func: async ({ scope, key, date, payload }) => {
    // Validate payload against the scope-specific schema
    const schema = SCOPE_SCHEMAS[scope];
    const parseResult = schema.safeParse(payload);

    if (!parseResult.success) {
      const issues = parseResult.error.issues.map(
        i => `  ${i.path.join('.')}: ${i.message}`
      ).join('\n');
      logger.warn(`emit_decision: schema validation failed for ${scope}/${key}: ${issues}`);
      return formatToolResult({
        ok: false,
        scope,
        key,
        error: `Schema validation failed. Fix these fields and retry:\n${issues}`,
      });
    }

    const validated = parseResult.data;
    const path = decisionsPath(scope, key, date);

    try {
      writeFileSync(
        path,
        JSON.stringify({ scope, key, date, generated_at: new Date().toISOString(), ...validated }, null, 2),
        'utf-8',
      );
      logger.info(`emit_decision: persisted ${scope}/${key} → ${path}`);
      return formatToolResult({
        ok: true,
        scope,
        key,
        date,
        path,
        summary: buildSummary(scope, validated as Record<string, unknown>),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`emit_decision: write failed for ${scope}/${key}: ${msg}`);
      return formatToolResult({ ok: false, scope, key, error: msg });
    }
  },
});

function buildSummary(scope: Scope, payload: Record<string, unknown>): string {
  switch (scope) {
    case 'position_review':
      return `${payload['verdict']} — ${payload['catalyst_status']} — ${payload['reason']}`;
    case 'intraday_catalyst':
      return `${payload['severity']} ${payload['direction']} — ${payload['recommendation_hint']}`;
    default:
      return `Decision recorded for scope: ${scope}`;
  }
}
