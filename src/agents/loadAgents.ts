/**
 * Agent definition loader.
 *
 * Discovers and parses all .md files from the agents/ directory at the project root.
 * Uses gray-matter (same as skill loader) for frontmatter parsing.
 * Results are cached after the first call.
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import matter from 'gray-matter';
import type { AgentDefinition, AgentModel } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// agents/ lives at project root — two levels up from src/agents/
const AGENTS_DIR = join(__dirname, '..', '..', 'agents');

// Module-level cache — populated on first call to getAgentDefinitions()
let _cache: Map<string, AgentDefinition> | null = null;

const VALID_MODELS = new Set<string>(['inherit', 'sonnet', 'opus', 'haiku']);

function parseAgentFile(filepath: string): AgentDefinition {
  const content = readFileSync(filepath, 'utf-8');
  const { data, content: body } = matter(content);

  if (!data.name || typeof data.name !== 'string') {
    throw new Error(`Agent at ${filepath} is missing required 'name' field`);
  }
  if (!data.description || typeof data.description !== 'string') {
    throw new Error(`Agent at ${filepath} is missing required 'description' field`);
  }

  const model: AgentModel = VALID_MODELS.has(data.model) ? data.model : 'inherit';
  const systemPromptText = body.trim();

  return {
    name: data.name as string,
    description: data.description as string,
    model,
    color: typeof data.color === 'string' ? data.color : undefined,
    tools: Array.isArray(data.tools) ? (data.tools as string[]) : undefined,
    disallowedTools: Array.isArray(data.disallowedTools) ? (data.disallowedTools as string[]) : undefined,
    maxTurns: typeof data.maxTurns === 'number' ? data.maxTurns : undefined,
    getSystemPrompt: () => systemPromptText,
    source: 'agents-dir',
    filename: filepath,
  };
}

/**
 * Load and cache all agent definitions from agents/ directory.
 * Returns a map of agent name → AgentDefinition.
 */
export function getAgentDefinitions(): Map<string, AgentDefinition> {
  if (_cache) return _cache;

  const cache = new Map<string, AgentDefinition>();

  if (!existsSync(AGENTS_DIR)) {
    _cache = cache;
    return cache;
  }

  let files: string[];
  try {
    files = readdirSync(AGENTS_DIR).filter(f => f.endsWith('.md'));
  } catch {
    _cache = cache;
    return cache;
  }

  for (const file of files) {
    const filepath = join(AGENTS_DIR, file);
    try {
      const agentDef = parseAgentFile(filepath);
      cache.set(agentDef.name, agentDef);
    } catch (e) {
      // Non-fatal: skip malformed agent files, continue loading others
      console.error(`[AgentLoader] Failed to load ${file}: ${e}`);
    }
  }

  _cache = cache;
  return cache;
}

/** Look up a single agent by name. Returns undefined if not found. */
export function getAgentDefinition(name: string): AgentDefinition | undefined {
  return getAgentDefinitions().get(name);
}

/** List all loaded agent definitions. */
export function listAgentDefinitions(): AgentDefinition[] {
  return Array.from(getAgentDefinitions().values());
}

/** Clear the cache — useful for testing. */
export function clearAgentCache(): void {
  _cache = null;
}
