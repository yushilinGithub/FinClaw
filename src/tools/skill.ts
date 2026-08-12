import { DynamicStructuredTool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { dirname, resolve } from 'path';
import { z } from 'zod';
import { getSkill, discoverSkills } from '../skills/index.js';
import { agentStorage } from '../utils/agent-context.js';
import { getCurrentDate } from '../agent/prompts.js';
import type { Skill } from '../skills/types.js';
import type { RegisteredTool } from './registry.js';

/**
 * Resolve the tool list for a sub-agent skill.
 *
 * | skillDef.tools value | Result                                              |
 * |----------------------|-----------------------------------------------------|
 * | undefined            | All registry tools (no restriction — legacy)        |
 * | ['a', 'b', ...]      | Only the named tools (restricted set)               |
 * | []                   | Empty list — reasoning-only agent, no tools needed  |
 */
function buildToolList(
  skillDef: Skill,
  registry: RegisteredTool[],
): { restrictedRegistered: RegisteredTool[]; restrictedTools: StructuredToolInterface[] } {
  if (skillDef.tools === undefined) {
    return { restrictedRegistered: registry, restrictedTools: registry.map((t) => t.tool) };
  }
  if (skillDef.tools.length === 0) {
    return { restrictedRegistered: [], restrictedTools: [] };
  }
  const allowedNames = new Set(skillDef.tools);
  const restrictedRegistered = registry.filter((t) => allowedNames.has(t.name));
  return { restrictedRegistered, restrictedTools: restrictedRegistered.map((t) => t.tool) };
}

/**
 * Rich description for the skill tool.
 * Used in the system prompt to guide the LLM on when and how to use this tool.
 */
export const SKILL_TOOL_DESCRIPTION = `
Execute a skill to get specialized instructions for complex tasks.

## When to Use

- When the user's query matches an available skill's description
- For complex workflows that benefit from structured guidance (e.g., DCF valuation, financial reports)
- When you need step-by-step instructions for a specialized task

## When NOT to Use

- For simple queries that don't require specialized workflows
- When no available skill matches the task
- To re-invoke the same skill you are currently executing

## Usage Notes

- Invoke the skill IMMEDIATELY when relevant, as your first action
- The skill returns instructions that you should follow to complete the task
- Use the skill name exactly as listed in Available Skills
- Pass any relevant arguments (like ticker symbols) via the args parameter
- You MAY invoke a DIFFERENT skill while following a skill's instructions —
  this is how sub-agent skills work. For example, a trading-research skill
  may instruct you to call skill("chinese-web-deepsearch", ...) as a step.
  This is expected and required — do not skip it.
`.trim();

/**
 * Run a sub-agent skill in an isolated context.
 * The sub-agent has access only to the tools listed in the skill's `tools` frontmatter.
 * Results are extracted from the section matching `output_key` in the final answer.
 *
 * Dynamic imports break the circular dependency chain:
 *   skill.ts → agent.ts → registry.ts → skill.ts
 *
 * @param skillDef   - Parsed skill definition (must have subagent: true)
 * @param args       - Optional caller arguments forwarded to sub-agent query
 * @param model      - LLM model identifier
 * @param signal     - Optional abort signal
 * @param onProgress - Optional callback for real-time status updates (tool names, etc.)
 */
async function runSubAgent(
  skillDef: Skill,
  args: string | undefined,
  model: string,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<string> {
  // Dynamic imports to avoid circular dependency (skill → agent → registry → skill)
  const [{ Agent }, { getToolRegistry }] = await Promise.all([
    import('../agent/agent.js'),
    import('./registry.js'),
  ]);

  // 1. Build restricted tool list from skill's `tools` frontmatter
  //
  // Semantics:
  //   tools: undefined  → all tools (no restriction — legacy behaviour)
  //   tools: ['a','b']  → restricted to named tools only
  //   tools: []         → intentionally no tools (reasoning-only sub-agents such as debate-bull/bear)
  const registry = getToolRegistry(model);
  const { restrictedRegistered, restrictedTools } = buildToolList(skillDef, registry);

  if (skillDef.tools !== undefined && skillDef.tools.length > 0 && restrictedTools.length === 0) {
    return (
      `Error: Sub-agent skill "${skillDef.name}" has no valid tools configured. ` +
      `Requested: [${skillDef.tools.join(', ')}]. ` +
      `Available: [${registry.map((t) => t.name).join(', ')}]`
    );
  }

  // 2. Build a focused system prompt for the sub-agent
  //    No SOUL, no memory, no skills section — just the tools it needs
  const toolDescriptions = restrictedRegistered
    .map((t) => `### ${t.name}\n\n${t.description}`)
    .join('\n\n');

  const toolSection = restrictedTools.length > 0
    ? [
        `## Available Tools`,
        ``,
        toolDescriptions,
        ``,
        `## Constraints`,
        ``,
        `- You have access ONLY to the tools listed above`,
        `- Do not attempt to call any other tool`,
        `- Do not invoke the skill tool — you are already inside a skill execution`,
        `- When your research is complete, write your final output and stop`,
      ].join('\n')
    : [
        `## Constraints`,
        ``,
        `- You have NO tools available — write your output entirely from the provided context`,
        `- Do not attempt to call any tool`,
        `- Do not invoke the skill tool — you are already inside a skill execution`,
        `- When you are done reasoning, write your final output and stop`,
      ].join('\n');

  const systemPrompt = [
    `You are a specialized research sub-agent. Your job is to complete the assigned task`,
    `and return a single structured result. Nothing else.`,
    ``,
    `Current date: ${getCurrentDate()}`,
    ``,
    `Your output will be consumed by a parent agent — be precise, structured, and complete.`,
    `Do not add preamble, meta-commentary, or notes about what you did.`,
    `Return only the final structured output described in your instructions.`,
    ``,
    toolSection,
  ].join('\n');

  // 3. Spawn child Agent with restricted tools and focused system prompt
  const childAgent = Agent.createSubAgent(
    model,
    restrictedTools,
    systemPrompt,
    skillDef.maxTurns ?? 12,
    signal,
  );

  // 4. Build query: skill instructions + caller args
  const query = args
    ? `${skillDef.instructions}\n\n---\n\nCaller arguments: ${args}`
    : skillDef.instructions;

  // 5. Run sub-agent to completion, collect the final answer, forward progress events
  let finalAnswer = '';
  for await (const event of agentStorage.run(skillDef.name, () => childAgent.run(query))) {
    if (event.type === 'tool_start') {
      onProgress?.(`${skillDef.name}: calling ${event.tool}`);
    }
    if (event.type === 'done') {
      finalAnswer = event.answer;
    }
  }

  if (!finalAnswer) {
    return `Error: Sub-agent "${skillDef.name}" produced no output.`;
  }

  // 6. Extract outputKey section from the final answer, if defined
  //    Matches "## <outputKey>" (case-insensitive, underscores treated as spaces)
  //    and returns from that heading to the end of the document
  if (skillDef.outputKey) {
    const heading = skillDef.outputKey.replace(/_/g, '[_ ]');
    const pattern = new RegExp(`(##\\s+${heading}[\\s\\S]*)`, 'i');
    const match = finalAnswer.match(pattern);
    if (match) {
      return match[1].trim();
    }
  }

  return finalAnswer;
}

/**
 * Run a sub-agent skill by name — the public API used by orchestrator tools
 * like `analyst_phase` that need to spawn sub-agents directly without going
 * through the skill tool invocation flow.
 *
 * @param skillName  - Name of the skill (must have subagent: true in frontmatter)
 * @param args       - Optional caller arguments string
 * @param model      - LLM model identifier
 * @param signal     - Optional abort signal
 * @param onProgress - Optional callback for real-time status updates
 */
export async function runSubAgentByName(
  skillName: string,
  args: string | undefined,
  model: string,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<string> {
  const skillDef = getSkill(skillName);
  if (!skillDef) {
    const available = discoverSkills()
      .filter((s) => s.subagent)
      .map((s) => s.name)
      .join(', ');
    return `Error: Sub-agent skill "${skillName}" not found. Available sub-agents: ${available || 'none'}`;
  }
  if (!skillDef.subagent) {
    return `Error: Skill "${skillName}" is not a sub-agent skill (missing subagent: true in frontmatter).`;
  }
  return runSubAgent(skillDef, args, model, signal, onProgress);
}

/**
 * Create the skill tool bound to a specific model.
 * When a skill has subagent: true in its frontmatter, the tool spawns an isolated
 * child Agent with restricted tools and returns only the structured output section.
 * Otherwise, it returns the skill's SKILL.md instructions for the main agent to follow.
 *
 * @param model - LLM model identifier, forwarded to sub-agent spawning
 * @param signal - Optional abort signal forwarded to sub-agent runs
 */
export function createSkillTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'skill',
    description: 'Execute a skill to get specialized instructions for a task. Returns instructions to follow.',
    schema: z.object({
      skill: z.string().describe('Name of the skill to invoke (e.g., "trading-research")'),
      args: z.string().optional().describe('Optional arguments for the skill (e.g., ticker symbol)'),
    }),
    func: async ({ skill: skillName, args }) => {
      const skillDef = getSkill(skillName);

      if (!skillDef) {
        const available = discoverSkills().map((s) => s.name).join(', ');
        return `Error: Skill "${skillName}" not found. Available skills: ${available || 'none'}`;
      }

      // Sub-agent mode: spawn isolated child agent, return structured output
      if (skillDef.subagent) {
        return runSubAgent(skillDef, args, model, signal);
      }

      // Standard mode: return SKILL.md instructions for the main agent to follow
      let result = `## Skill: ${skillDef.name}\n\n`;

      if (args) {
        result += `**Arguments provided:** ${args}\n\n`;
      }

      // Resolve relative markdown links to absolute paths so the agent's
      // read_file tool can find referenced files in the skill directory.
      const skillDir = dirname(skillDef.path);
      const resolved = skillDef.instructions.replace(
        /\[([^\]]+)\]\(([^)]+\.md)\)/g,
        (_match, label, relPath) => {
          if (relPath.startsWith('/') || relPath.startsWith('http')) return _match;
          return `[${label}](${resolve(skillDir, relPath)})`;
        },
      );

      result += resolved;
      return result;
    },
  });
}
