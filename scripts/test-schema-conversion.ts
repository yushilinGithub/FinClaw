/**
 * Reproduce + test fix for the "Transforms cannot be represented in JSON Schema" error.
 *
 * Zod 4's z.toJSONSchema() is the same conversion path @langchain/core 1.x uses
 * when bindTools() serializes a tool's schema for the OpenAI/DashScope tools API.
 * If a schema contains a transform/preprocess/coerce, it throws — which is what
 * the running agent hits on iteration 1.
 *
 * Run:  bun run scripts/test-schema-conversion.ts
 */

import { z } from 'zod';
// This is the EXACT converter @langchain/core 1.x uses when bindTools()
// serializes a tool's schema for the OpenAI/DashScope tools API.
import { toJsonSchema } from '@langchain/core/utils/json_schema';

// ──────────────────────────────────────────────────────────────────────────────
// Suite runner
// ──────────────────────────────────────────────────────────────────────────────

let pass = 0;
let fail = 0;

function expectOk(label: string, schema: z.ZodType<unknown>): void {
  try {
    toJsonSchema(schema);
    console.log(`  ✓ ${label} — converts cleanly`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${label} — UNEXPECTED ERROR: ${(e as Error).message}`);
    fail++;
  }
}

function expectFail(label: string, schema: z.ZodType<unknown>): void {
  try {
    toJsonSchema(schema);
    console.log(`  ✗ ${label} — UNEXPECTED SUCCESS (should have thrown)`);
    fail++;
  } catch (e) {
    console.log(`  ✓ ${label} — correctly throws: ${(e as Error).message.slice(0, 80)}`);
    pass++;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 0. Production tools — pulls the real registered schemas
// ──────────────────────────────────────────────────────────────────────────────

console.log('\n[0] Production tools (as currently shipped)\n');

const { chineseWebSearchTool } = await import('../src/tools/search/chinese-search.ts');
const { frontGateScreenTool }  = await import('../src/tools/research/front-gate.ts');
const { emitVerdictTool }      = await import('../src/tools/research/emit-verdict.ts');

for (const tool of [chineseWebSearchTool, frontGateScreenTool, emitVerdictTool]) {
  try {
    toJsonSchema(tool.schema as z.ZodType<unknown>);
    console.log(`  ✓ ${tool.name} — converts cleanly`);
  } catch (e) {
    console.log(`  ✗ ${tool.name} — THROWS: ${(e as Error).message}`);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 1. chinese_web_search — currently broken
// ──────────────────────────────────────────────────────────────────────────────

console.log('\n[1] chinese_web_search\n');

const currentChineseSearchSchema = z.object({
  queries: z.preprocess(
    (v) => Array.isArray(v) ? v.slice(0, 10) : v,
    z.array(z.string()).min(1).max(10),
  ).describe('List of Chinese search queries (1–10; over 10 is truncated).'),
  max_results: z.number().int().min(1).max(10).default(5),
});
expectFail('  current   (z.preprocess on queries)', currentChineseSearchSchema);

const proposedChineseSearchSchema = z.object({
  queries: z.array(z.string()).min(1)
    .describe('List of Chinese search queries (1–10; over 10 is truncated).'),
  max_results: z.number().int().min(1).max(10).default(5),
});
expectOk('  proposed  (plain z.array, slice in func)', proposedChineseSearchSchema);

// ──────────────────────────────────────────────────────────────────────────────
// 2. front_gate_screen — already fine (z.coerce.number is unwrapped by langchain
//    interop). Asserting it stays clean so future edits don't break it.
// ──────────────────────────────────────────────────────────────────────────────

console.log('\n[2] front_gate_screen — no change required\n');

const currentNumLike = z.coerce.number();
const currentFrontGateSchema = z.object({
  candidates: z.array(z.object({
    code:           z.string(),
    name:           z.string(),
    current_price:  currentNumLike.nullable(),
    volume_today:   currentNumLike.nullable(),
    market_cap_yi:  currentNumLike.nullable(),
    is_trading_halted: z.boolean().nullish(),
  })).min(1),
  min_market_cap_yi: currentNumLike.nullish(),
});
expectOk('  current   (z.coerce.number works as-is)', currentFrontGateSchema);

// ──────────────────────────────────────────────────────────────────────────────
// 3. emit_verdict (ResearchVerdictSchema) — currently broken
// ──────────────────────────────────────────────────────────────────────────────

console.log('\n[3] emit_verdict (ResearchVerdictSchema)\n');

const BookSignalEnum = z.enum([
  'STRONG_ACCUMULATION', 'BUY_PRESSURE', 'BALANCED',
  'SELL_PRESSURE', 'STRONG_DISTRIBUTION', 'UNKNOWN',
]);

const currentNullableNumber = z.preprocess(
  (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  },
  z.number().nullable(),
);
const currentTolerantBookSignal = z.preprocess(
  (v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim().toUpperCase().replace(/\s+/g, '_');
    return s;
  },
  BookSignalEnum.nullable(),
);
const currentResearchVerdictSchema = z.object({
  ticker:              z.string(),
  pe:                  currentNullableNumber,
  pb:                  currentNullableNumber,
  rsi:                 currentNullableNumber,
  flow_15d_yi:         currentNullableNumber,
  book_signal:         currentTolerantBookSignal,
  stop_suggestion_pct: z.coerce.number().refine(Number.isFinite, 'must be a finite number'),
});
expectFail('  current   (z.preprocess + z.coerce.number)', currentResearchVerdictSchema);

// Proposed: z.coerce.number unwraps to plain `number` in JSON Schema (LangChain-
// clean) but at runtime still accepts the stringly-typed numbers DeepSeek emits.
// Same trick front_gate_screen already uses successfully.
const proposedNullableNumber = z.coerce.number().nullable();
const proposedBookSignal = BookSignalEnum.nullable();
const proposedResearchVerdictSchema = z.object({
  ticker:              z.string(),
  pe:                  proposedNullableNumber,
  pb:                  proposedNullableNumber,
  rsi:                 proposedNullableNumber,
  flow_15d_yi:         proposedNullableNumber,
  book_signal:         proposedBookSignal,
  stop_suggestion_pct: z.coerce.number(),
});
expectOk('  proposed  (z.coerce.number().nullable + plain enum)', proposedResearchVerdictSchema);

// Confirm runtime tolerance for the common DeepSeek quirk (stringly-typed numbers)
const r = proposedResearchVerdictSchema.safeParse({
  ticker: '600519',
  pe: '32.4', pb: null, rsi: '70', flow_15d_yi: 42.7,
  book_signal: 'STRONG_ACCUMULATION',
  stop_suggestion_pct: '8',
});
if (r.success && r.data.pe === 32.4 && r.data.rsi === 70 && r.data.stop_suggestion_pct === 8) {
  console.log(`  ✓ proposed schema coerces stringly-typed numbers at runtime`);
  pass++;
} else {
  console.log(`  ✗ proposed schema lost tolerance:`, r.success ? r.data : r.error.message);
  fail++;
}

// ──────────────────────────────────────────────────────────────────────────────
// 4. Validate the "tolerance moves into func" pattern actually works
// ──────────────────────────────────────────────────────────────────────────────

console.log('\n[4] Tolerance preserved inside func (safeParse on raw input)\n');

// Simulate what func() would do for emit_verdict:
//   raw input from agent → strict tolerant schema → typed verdict
const InternalVerdictSchema = currentResearchVerdictSchema; // same tolerance, used post-LLM

const messyAgentPayload: Record<string, unknown> = {
  ticker:              '600519',
  pe:                  '32.4',          // string — must coerce
  pb:                  '',              // empty → null
  rsi:                 'N/A',           // junk → null
  flow_15d_yi:         42.7,            // already a number
  book_signal:         'strong accumulation',  // lowercase + space → STRONG_ACCUMULATION
  stop_suggestion_pct: '8',
};
const parsed = InternalVerdictSchema.safeParse(messyAgentPayload);
if (parsed.success) {
  console.log(`  ✓ tolerant safeParse handled messy input:`);
  console.log(`      pe=${parsed.data.pe} pb=${parsed.data.pb} rsi=${parsed.data.rsi}`);
  console.log(`      book_signal=${parsed.data.book_signal} stop=${parsed.data.stop_suggestion_pct}`);
  pass++;
} else {
  console.log(`  ✗ tolerant safeParse FAILED on the very input it was designed for:`);
  console.log(parsed.error.message);
  fail++;
}

// ──────────────────────────────────────────────────────────────────────────────
// Summary
// ──────────────────────────────────────────────────────────────────────────────

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
