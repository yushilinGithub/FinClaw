/**
 * Agent definition types — mirrors Claude Code's AgentDefinition.
 * Agents are loaded from markdown files in agents/ at the project root.
 */

export type AgentModel = 'inherit' | 'sonnet' | 'opus' | 'haiku';

export interface AgentDefinition {
  /** Unique identifier — matches the filename without .md */
  name: string;
  /** Description shown in the Agent tool's prompt (whenToUse) */
  description: string;
  /**
   * Tool name allowlist. undefined = all tools available in the parent session.
   * Mirrors Claude Code's BaseAgentDefinition.tools field.
   */
  tools?: string[];
  /** Tool name denylist — subtracted from the allowlist */
  disallowedTools?: string[];
  /** Model override. 'inherit' (default) uses the parent model. */
  model: AgentModel;
  /** UI color hint */
  color?: string;
  /** Maximum agent loop iterations (default: 12) */
  maxTurns?: number;
  /**
   * Returns the agent's system prompt (markdown body of the definition file).
   * Closure over parsed content — called at spawn time.
   */
  getSystemPrompt: () => string;
  source: 'agents-dir';
  /** Absolute path to the .md file */
  filename: string;
}
