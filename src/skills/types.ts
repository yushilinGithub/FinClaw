/**
 * Source of a skill definition.
 * - builtin: Shipped with FinClaw (src/skills/builtin/)
 * - project: Project-level skills (.finclaw/skills/)
 */
export type SkillSource = 'builtin' | 'user' | 'project';

/**
 * Skill metadata - lightweight info loaded at startup for system prompt injection.
 * Only contains the name and description from YAML frontmatter.
 */
export interface SkillMetadata {
  /** Unique skill name (e.g., "trading-research") */
  name: string;
  /** Description of when to use this skill */
  description: string;
  /** Optional list of exact trigger phrases for programmatic query matching */
  triggers?: string[];
  /** Absolute path to the SKILL.md file */
  path: string;
  /** Where this skill was discovered from */
  source: SkillSource;
  /**
   * When true, this skill runs as an isolated sub-agent with its own context window
   * and a restricted tool set. Sub-agent skills are hidden from the main system prompt
   * and cannot be triggered by user queries — they are only invokable via the skill tool
   * from within another skill's instructions.
   */
  subagent?: boolean;
  /**
   * Allowlist of tool names available to the sub-agent.
   * Only relevant when subagent is true. Tools not in this list are inaccessible.
   */
  tools?: string[];
  /**
   * Maximum agent loop iterations for the sub-agent (default: 12).
   * Only relevant when subagent is true.
   */
  maxTurns?: number;
  /**
   * Markdown section heading (without ##) to extract from the sub-agent's final answer
   * and return to the parent agent. If not found, the full answer is returned.
   * Only relevant when subagent is true.
   */
  outputKey?: string;
}

/**
 * Full skill definition with instructions loaded on-demand.
 * Extends metadata with the full SKILL.md body content.
 */
export interface Skill extends SkillMetadata {
  /** Full instructions from SKILL.md body (loaded when skill is invoked) */
  instructions: string;
}
