import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatOllama } from '@langchain/ollama';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { StructuredToolInterface } from '@langchain/core/tools';
import { Runnable } from '@langchain/core/runnables';
import { z } from 'zod';
import { DEFAULT_SYSTEM_PROMPT } from '@/agent/prompts';
import type { TokenUsage } from '@/agent/types';
import { logger } from '@/utils';
import { classifyError, isNonRetryableError } from '@/utils/errors';
import { resolveProvider, getProviderById } from '@/providers';

export const DEFAULT_PROVIDER = process.env.DEFAULT_PROVIDER ?? '';
export const DEFAULT_MODEL = process.env.DEFAULT_MODEL ?? '';
if (!DEFAULT_MODEL) {
  throw new Error('DEFAULT_MODEL is not set in .env (e.g., DEFAULT_MODEL=deepseek-v4-pro)');
}
if (!DEFAULT_PROVIDER) {
  throw new Error('DEFAULT_PROVIDER is not set in .env (e.g., DEFAULT_PROVIDER=deepseek)');
}

// ── Suppress LangChain's noisy chunk-merge warnings ───────────────────────────
// Volcano Engine (and some OpenAI-compatible APIs) send usage fields in every
// SSE chunk. LangChain's AIMessageChunk.concat() warns when it sees duplicate
// fields with mismatched types. Silence this specific internal warning since it
// does not affect correctness — usage is extracted from the final message.
{
  const _origError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    const msg = String(args[0] ?? '');
    if (msg.startsWith('field[') && msg.includes('already exists in this message chunk')) return;
    _origError(...args);
  };

  const _origWarn = console.warn.bind(console);
  console.warn = (...args: unknown[]) => {
    const msg = String(args[0] ?? '');
    if (msg.startsWith('field[') && msg.includes('already exists in this message chunk')) return;
    _origWarn(...args);
  };
}

/**
 * Gets the fast model variant for the given provider.
 * Falls back to the provided model if no fast variant is configured (e.g., Ollama).
 */
export function getFastModel(modelProvider: string, fallbackModel: string): string {
  return getProviderById(modelProvider)?.fastModel ?? fallbackModel;
}

// Generic retry helper with exponential backoff
async function withRetry<T>(fn: () => Promise<T>, provider: string, maxAttempts = 3): Promise<T> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const errorType = classifyError(message);
      logger.error(`[${provider} API] ${errorType} error (attempt ${attempt + 1}/${maxAttempts}): ${message}`);

      if (isNonRetryableError(message)) {
        throw new Error(`[${provider} API] ${message}`);
      }

      if (attempt === maxAttempts - 1) {
        throw new Error(`[${provider} API] ${message}`);
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw new Error('Unreachable');
}

// Model provider configuration
interface ModelOpts {
  streaming: boolean;
}

type ModelFactory = (name: string, opts: ModelOpts) => BaseChatModel;

function getApiKey(envVar: string): string {
  const apiKey = process.env[envVar];
  if (!apiKey) {
    throw new Error(`[LLM] ${envVar} not found in environment variables`);
  }
  return apiKey;
}

// Factories keyed by provider id — prefix routing is handled by resolveProvider()
const MODEL_FACTORIES: Record<string, ModelFactory> = {
  anthropic: (name, opts) =>
    new ChatAnthropic({
      model: name,
      ...opts,
      apiKey: getApiKey('ANTHROPIC_API_KEY'),
    }),
  google: (name, opts) =>
    new ChatGoogleGenerativeAI({
      model: name,
      ...opts,
      apiKey: getApiKey('GOOGLE_API_KEY'),
    }),
  xai: (name, opts) =>
    new ChatOpenAI({
      model: name,
      ...opts,
      apiKey: getApiKey('XAI_API_KEY'),
      configuration: {
        baseURL: 'https://api.x.ai/v1',
      },
    }),
  openrouter: (name, opts) =>
    new ChatOpenAI({
      model: name.replace(/^openrouter:/, ''),
      ...opts,
      apiKey: getApiKey('OPENROUTER_API_KEY'),
      configuration: {
        baseURL: 'https://openrouter.ai/api/v1',
      },
    }),
  moonshot: (name, opts) =>
    new ChatOpenAI({
      model: name,
      ...opts,
      apiKey: getApiKey('MOONSHOT_API_KEY'),
      configuration: {
        baseURL: 'https://api.moonshot.cn/v1',
      },
    }),
  deepseek: (name, opts) =>
    new ChatOpenAI({
      model: name,
      ...opts,
      // Volcano Engine sends usage in every SSE chunk; disable per-chunk usage
      // to avoid LangChain duplicate-field warnings. Token counts are still
      // extracted from the final accumulated message's response_metadata.
      streamUsage: false,
      apiKey: getApiKey('DEEPSEEK_API_KEY'),
      configuration: {
        baseURL: process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com',
      },
    }),
  ollama: (name, opts) =>
    new ChatOllama({
      model: name.replace(/^ollama:/, ''),
      ...opts,
      ...(process.env.OLLAMA_BASE_URL ? { baseUrl: process.env.OLLAMA_BASE_URL } : {}),
    }),
};

const DEFAULT_FACTORY: ModelFactory = (name, opts) =>
  new ChatOpenAI({
    model: name,
    ...opts,
    apiKey: getApiKey('OPENAI_API_KEY'),
  });

export function getChatModel(
  modelName: string = DEFAULT_MODEL,
  streaming: boolean = false
): BaseChatModel {
  const opts: ModelOpts = { streaming };
  const provider = resolveProvider(modelName);
  const factory = MODEL_FACTORIES[provider.id] ?? DEFAULT_FACTORY;
  return factory(modelName, opts);
}

interface CallLlmOptions {
  model?: string;
  systemPrompt?: string;
  outputSchema?: z.ZodType<unknown>;
  tools?: StructuredToolInterface[];
  signal?: AbortSignal;
}

export interface LlmResult {
  response: AIMessage | string;
  usage?: TokenUsage;
}

function extractUsage(result: unknown): TokenUsage | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const msg = result as Record<string, unknown>;

  const usageMetadata = msg.usage_metadata;
  if (usageMetadata && typeof usageMetadata === 'object') {
    const u = usageMetadata as Record<string, unknown>;
    const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
    const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    const total = typeof u.total_tokens === 'number' ? u.total_tokens : input + output;
    return { inputTokens: input, outputTokens: output, totalTokens: total };
  }

  const responseMetadata = msg.response_metadata;
  if (responseMetadata && typeof responseMetadata === 'object') {
    const rm = responseMetadata as Record<string, unknown>;
    if (rm.usage && typeof rm.usage === 'object') {
      const u = rm.usage as Record<string, unknown>;
      const input = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
      const output = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
      const total = typeof u.total_tokens === 'number' ? u.total_tokens : input + output;
      return { inputTokens: input, outputTokens: output, totalTokens: total };
    }
  }

  return undefined;
}

/**
 * Build messages with Anthropic cache_control on the system prompt.
 * Marks the system prompt as ephemeral so Anthropic caches the prefix,
 * reducing input token costs by ~90% on subsequent calls.
 */
function buildAnthropicMessages(systemPrompt: string, userPrompt: string) {
  return [
    new SystemMessage({
      content: [
        {
          type: 'text' as const,
          text: systemPrompt,
          cache_control: { type: 'ephemeral' },
        },
      ],
    }),
    new HumanMessage(userPrompt),
  ];
}

/**
 * Discriminated union for streaming items yielded by callLlmStream.
 * 'token' items arrive incrementally; 'done' is the final accumulated result.
 */
export type LlmStreamItem =
  | { type: 'token'; text: string }
  | { type: 'done'; response: AIMessage | string; usage?: TokenUsage };

/**
 * Stream the LLM response token by token.
 * Yields 'token' items for each text chunk, then a single 'done' item with the
 * full accumulated AIMessage (preserving tool_calls if any).
 */
export async function* callLlmStream(
  prompt: string,
  options: CallLlmOptions = {},
): AsyncGenerator<LlmStreamItem> {
  const { model = DEFAULT_MODEL, systemPrompt, tools, signal } = options;
  const finalSystemPrompt = systemPrompt || DEFAULT_SYSTEM_PROMPT;

  const llm = getChatModel(model, true); // streaming: true

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let runnable: Runnable<any, any> = llm;
  if (tools && tools.length > 0 && llm.bindTools) {
    runnable = llm.bindTools(tools);
  }

  const provider = resolveProvider(model);
  const invokeOpts = signal ? { signal } : undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let streamIterable: AsyncIterable<any>;

  if (provider.id === 'anthropic') {
    const messages = buildAnthropicMessages(finalSystemPrompt, prompt);
    streamIterable = await withRetry(
      () => runnable.stream(messages, invokeOpts),
      provider.displayName,
    );
  } else {
    // Use raw message objects instead of ChatPromptTemplate to avoid LangChain
    // treating {placeholders} in the system prompt as unbound template variables.
    const messages = [new SystemMessage(finalSystemPrompt), new HumanMessage(prompt)];
    streamIterable = await withRetry(
      () => runnable.stream(messages, invokeOpts),
      provider.displayName,
    );
  }

  const chunks: AIMessageChunk[] = [];

  for await (const chunk of streamIterable) {
    chunks.push(chunk as AIMessageChunk);
    const text = typeof chunk.content === 'string' ? chunk.content : '';
    if (text) yield { type: 'token', text };
  }

  if (chunks.length === 0) {
    yield { type: 'done', response: '' };
    return;
  }

  const finalMessage = chunks.reduce(
    (acc: AIMessageChunk, chunk: AIMessageChunk) => acc.concat(chunk),
  );
  const usage = extractUsage(finalMessage);
  yield { type: 'done', response: finalMessage as unknown as AIMessage, usage };
}

export async function callLlm(prompt: string, options: CallLlmOptions = {}): Promise<LlmResult> {
  const { model = DEFAULT_MODEL, systemPrompt, outputSchema, tools, signal } = options;
  const finalSystemPrompt = systemPrompt || DEFAULT_SYSTEM_PROMPT;

  const llm = getChatModel(model, false);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let runnable: Runnable<any, any> = llm;

  if (outputSchema) {
    runnable = llm.withStructuredOutput(outputSchema, { strict: false });
  } else if (tools && tools.length > 0 && llm.bindTools) {
    runnable = llm.bindTools(tools);
  }

  const invokeOpts = signal ? { signal } : undefined;
  const provider = resolveProvider(model);
  let result;

  if (provider.id === 'anthropic') {
    // Anthropic: use explicit messages with cache_control for prompt caching (~90% savings)
    const messages = buildAnthropicMessages(finalSystemPrompt, prompt);
    result = await withRetry(() => runnable.invoke(messages, invokeOpts), provider.displayName);
  } else {
    // Use raw message objects instead of ChatPromptTemplate to avoid LangChain
    // treating {placeholders} in the system prompt as unbound template variables.
    const messages = [new SystemMessage(finalSystemPrompt), new HumanMessage(prompt)];
    result = await withRetry(() => runnable.invoke(messages, invokeOpts), provider.displayName);
  }
  const usage = extractUsage(result);

  // If no outputSchema and no tools, extract content from AIMessage
  // When tools are provided, return the full AIMessage to preserve tool_calls
  if (!outputSchema && !tools && result && typeof result === 'object' && 'content' in result) {
    return { response: (result as { content: string }).content, usage };
  }
  return { response: result as AIMessage, usage };
}
