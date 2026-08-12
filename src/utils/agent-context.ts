import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Stores the current agent name for the active async execution context.
 * Set before spawning a sub-agent; automatically inherited by all async
 * operations (tool calls, fetches, etc.) within that agent's run.
 */
export const agentStorage = new AsyncLocalStorage<string>();

/** Returns the current agent name, or 'main' if no context is set. */
export function getAgentName(): string {
  return agentStorage.getStore() ?? 'main';
}
