/**
 * Standalone LLM API smoke test.
 *
 * Uses the project's own getChatModel() so it exercises the exact same
 * provider routing, base URL, API key, and message construction as the
 * agent loop — but skips the agent / tools / skills stack.
 *
 * Usage:
 *   bun run scripts/test-llm.ts                # uses .env DEFAULT_PROVIDER + DEFAULT_MODEL
 *   bun run scripts/test-llm.ts --stream       # also test streaming
 *   bun run scripts/test-llm.ts --model anthropic:claude-sonnet-4-6
 *
 * Exit codes:
 *   0 — call succeeded and returned non-empty content
 *   1 — call failed (network, auth, model error, etc.)
 *   2 — call returned empty content (provider responded but no text)
 */
import { config } from 'dotenv';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';

config({ quiet: true });

const args = process.argv.slice(2);
const wantStream = args.includes('--stream');
const modelIdx = args.indexOf('--model');
const modelOverride = modelIdx >= 0 ? args[modelIdx + 1] : undefined;

const PROMPT = 'Reply with the single word "pong" and nothing else.';

async function main() {
  const { getChatModel, DEFAULT_MODEL, DEFAULT_PROVIDER } = await import('../src/model/llm.ts');
  const { resolveProvider } = await import('../src/providers.ts');

  const model = modelOverride ?? DEFAULT_MODEL;
  const provider = resolveProvider(model);

  console.log('─── LLM smoke test ─────────────────────────');
  console.log(`DEFAULT_PROVIDER  : ${DEFAULT_PROVIDER}`);
  console.log(`DEFAULT_MODEL     : ${DEFAULT_MODEL}`);
  console.log(`Resolved provider : ${provider.id} (${provider.displayName})`);
  console.log(`Model under test  : ${model}`);
  if (provider.id === 'deepseek') {
    console.log(`DEEPSEEK_API_BASE : ${process.env.DEEPSEEK_API_BASE || '(default)'}`);
    console.log(`DEEPSEEK_API_KEY  : ${process.env.DEEPSEEK_API_KEY ? '(set)' : '(missing!)'}`);
  }
  console.log(`Prompt            : ${PROMPT}`);
  console.log('────────────────────────────────────────────');

  // ── Non-streaming ───────────────────────────────────────────────────────────
  const llm = getChatModel(model, false);
  const messages = [new SystemMessage('You are a terse assistant.'), new HumanMessage(PROMPT)];

  const t0 = Date.now();
  let result;
  try {
    result = await llm.invoke(messages);
  } catch (err) {
    console.error(`\n❌ invoke() FAILED after ${Date.now() - t0}ms`);
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  }
  const elapsed = Date.now() - t0;

  const content = typeof result.content === 'string'
    ? result.content
    : JSON.stringify(result.content);
  const usage = (result as { usage_metadata?: unknown }).usage_metadata
    ?? (result as { response_metadata?: { usage?: unknown } }).response_metadata?.usage;

  console.log(`\n✓ invoke() returned in ${elapsed}ms`);
  console.log(`Content (${content.length} chars): ${JSON.stringify(content)}`);
  if (usage) console.log(`Usage           : ${JSON.stringify(usage)}`);

  if (!content.trim()) {
    console.error('\n⚠ Empty content — provider responded but with no text.');
    process.exit(2);
  }

  // ── Streaming (optional) ────────────────────────────────────────────────────
  if (wantStream) {
    console.log('\n─── streaming test ─────────────────────────');
    const sLlm = getChatModel(model, true);
    const t1 = Date.now();
    let firstTokenAt: number | null = null;
    let buf = '';
    try {
      const stream = await sLlm.stream(messages);
      process.stdout.write('Stream: ');
      for await (const chunk of stream) {
        const text = typeof chunk.content === 'string' ? chunk.content : '';
        if (text) {
          if (firstTokenAt === null) firstTokenAt = Date.now() - t1;
          buf += text;
          process.stdout.write(text);
        }
      }
      process.stdout.write('\n');
    } catch (err) {
      console.error(`\n❌ stream() FAILED after ${Date.now() - t1}ms`);
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exit(1);
    }
    console.log(`First token TTFT : ${firstTokenAt}ms`);
    console.log(`Total stream     : ${Date.now() - t1}ms, ${buf.length} chars`);
  }

  console.log('\n✅ LLM API is reachable and returning content.');
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
