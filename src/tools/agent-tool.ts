/**
 * Agent tool — Claude Code-style sub-agent spawning primitive.
 *
 * Replaces the hardcoded analyst_phase tool. The LLM calls this tool with a
 * subagent_type (agent name) and a prompt. The runtime resolves the agent
 * definition from agents/*.md, restricts its tool access to the agent's
 * declared tools list, and spawns an isolated child Agent.
 *
 * Parallel execution: when the LLM emits multiple Agent tool_use blocks in
 * one assistant message, tool-executor.ts runs them concurrently via Promise.all.
 * This is the same pattern as Claude Code's multi-agent orchestration.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { getAgentDefinition, listAgentDefinitions } from '../agents/loadAgents.js';
import { getCurrentDate } from '../agent/prompts.js';
import type { AgentDefinition } from '../agents/types.js';
import { logger } from '../utils/logger.js';
import { agentStorage } from '../utils/agent-context.js';

export const AGENT_TOOL_NAME = 'Agent';

// ── System prompt builder ─────────────────────────────────────────────────────

/**
 * Build the system prompt for a spawned sub-agent.
 * Structure: agent instructions (markdown body) → current date → available tools → constraints.
 * Mirrors Claude Code's getAgentSystemPrompt() pattern.
 */
function buildSubAgentSystemPrompt(
  agentDef: AgentDefinition,
  toolDescriptions: string,
  allowedToolNames: string[],
): string {
  const toolList = allowedToolNames.join(', ');
  return [
    agentDef.getSystemPrompt(),
    '',
    `Current date: ${getCurrentDate()}`,
    '',
    '## Available Tools',
    '',
    toolDescriptions,
    '',
    '## Constraints',
    '',
    `- Your ONLY callable tools are: ${toolList}`,
    '- Calling any tool not in that list will throw an error — do not attempt it',
    '- The Agent tool is never available to sub-agents (no nested spawning)',
    '- Your output will be consumed by a parent agent — be precise and structured',
    '- When your research is complete, write your final output and stop',
  ].join('\n');
}

// ── Tool description for the main agent ──────────────────────────────────────

function buildAgentToolDescription(agents: AgentDefinition[]): string {
  const agentList = agents
    .map(a => `- **${a.name}**: ${a.description.split('\n')[0].trim()}`)
    .join('\n');

  return `
Spawn an isolated sub-agent to complete a focused research task.

## When to Use

- When a task requires a specialized analyst (market, fundamentals, sentiment, news/macro)
- To run multiple independent research tasks in parallel — emit multiple Agent tool calls
  in the same response turn and they will execute concurrently
- When you need an isolated context with restricted tool access

## Parallel Execution

To run agents in parallel, call this tool multiple times in a single response.
All Agent calls in one turn execute concurrently. Wait until all results are returned
before proceeding to the next phase.

## Available Agents

${agentList}

## Parameters

- **subagent_type**: exact agent name from the list above
- **prompt**: full task instructions including ticker, company, type, and any other context the agent needs
- **description**: 3–5 word summary for progress display (e.g. "market analysis 贵州茅台")
`.trim();
}

// ── Tool factory ──────────────────────────────────────────────────────────────

/**
 * Create the Agent tool bound to a specific model.
 *
 * @param model  - LLM model forwarded to spawned sub-agents
 * @param signal - Abort signal forwarded to sub-agent runs
 */
export function createAgentTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  const agents = listAgentDefinitions();

  return new DynamicStructuredTool({
    name: AGENT_TOOL_NAME,
    description: buildAgentToolDescription(agents),
    schema: z.object({
      subagent_type: z
        .string()
        .describe('Agent name — must exactly match one of the available agents listed above'),
      prompt: z
        .string()
        .describe('Full task instructions for the agent, including ticker, company, type, and context'),
      description: z
        .string()
        .describe('3–5 word summary for progress display (e.g. "market analysis 贵州茅台")'),
    }),

    func: async ({ subagent_type, prompt, description }, _runManager, config?: RunnableConfig) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;

      // Resolve agent definition
      const agentDef = getAgentDefinition(subagent_type);
      if (!agentDef) {
        const available = listAgentDefinitions().map(a => a.name).join(', ');
        logger.error(`[Agent tool] "${subagent_type}" not found`, { available });
        return `Error: Agent type "${subagent_type}" not found. Available agents: ${available || 'none'}`;
      }

      logger.info(`[Agent tool] spawning "${subagent_type}" — ${description}`);
      onProgress?.(`[${subagent_type}] starting — ${description}`);

      // Dynamic imports to break circular dependency: agent-tool → registry → agent-tool
      const [{ Agent }, { getToolRegistry }] = await Promise.all([
        import('../agent/agent.js'),
        import('./registry.js'),
      ]);

      // Resolve restricted tool set from the agent's tools allowlist
      const registry = getToolRegistry(model);
      const allowedNames = agentDef.tools ? new Set(agentDef.tools) : null;
      const disallowed = new Set(agentDef.disallowedTools ?? []);

      const restrictedRegistered = registry.filter(t => {
        if (disallowed.has(t.name)) return false;
        if (allowedNames && !allowedNames.has(t.name)) return false;
        // Never give sub-agents the Agent tool itself (no nested spawning)
        if (t.name === AGENT_TOOL_NAME) return false;
        return true;
      });

      if (restrictedRegistered.length === 0) {
        const msg = `Agent "${subagent_type}" has no valid tools configured`;
        logger.error(`[Agent tool] ${msg}`, {
          requested: agentDef.tools ?? [],
          available: registry.map(t => t.name),
        });
        return `Error: ${msg}. Requested: [${(agentDef.tools ?? []).join(', ')}]. Available: [${registry.map(t => t.name).join(', ')}]`;
      }

      logger.info(`[Agent tool] "${subagent_type}" tools resolved`, {
        tools: restrictedRegistered.map(t => t.name),
        model: agentDef.model === 'inherit' ? model : agentDef.model,
        maxTurns: agentDef.maxTurns ?? 12,
      });

      const restrictedTools = restrictedRegistered.map(t => t.tool);

      // Build tool descriptions for the agent's system prompt
      const toolDescriptions = restrictedRegistered
        .map(t => `### ${t.name}\n\n${t.description}`)
        .join('\n\n');

      const systemPrompt = buildSubAgentSystemPrompt(agentDef, toolDescriptions, restrictedRegistered.map(t => t.name));

      // Resolve effective model: 'inherit' uses parent model
      const effectiveModel = agentDef.model === 'inherit' ? model : agentDef.model;

      // Spawn isolated child agent
      const childAgent = Agent.createSubAgent(
        effectiveModel,
        restrictedTools,
        systemPrompt,
        agentDef.maxTurns ?? 12,
        signal,
      );

      let finalAnswer = '';
      let toolCallCount = 0;
      const toolErrors: string[] = [];

      for await (const event of agentStorage.run(subagent_type, () => childAgent.run(prompt))) {
        if (event.type === 'tool_start') {
          toolCallCount++;
          logger.debug(`[Agent tool][${subagent_type}] → ${event.tool}`, event.args);
          onProgress?.(`[${subagent_type}] calling ${event.tool}`);
        }
        if (event.type === 'tool_error') {
          toolErrors.push(`${event.tool}: ${event.error}`);
          logger.error(`[Agent tool][${subagent_type}] tool error in ${event.tool}`, { error: event.error });
        }
        if (event.type === 'done') {
          finalAnswer = event.answer;
          const isError = finalAnswer.startsWith('Error:') || finalAnswer.startsWith('Reached maximum');
          logger.info(`[Agent tool] "${subagent_type}" finished`, {
            iterations: event.iterations,
            toolCalls: toolCallCount,
            toolErrors: toolErrors.length > 0 ? toolErrors : undefined,
            answerPreview: finalAnswer.slice(0, 200),
            failed: isError,
          });
        }
      }

      onProgress?.(`[${subagent_type}] complete`);

      if (!finalAnswer) {
        logger.error(`[Agent tool] "${subagent_type}" produced no output`, { toolCallCount, toolErrors });
        return `Error: Agent "${subagent_type}" produced no output.`;
      }

      return finalAnswer;
    },
  });
}
