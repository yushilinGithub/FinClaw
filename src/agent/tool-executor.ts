import { AIMessage } from '@langchain/core/messages';
import { StructuredToolInterface } from '@langchain/core/tools';
import { createProgressChannel } from '../utils/progress-channel.js';
import { AGENT_TOOL_NAME } from '../tools/agent-tool.js';
import { logger } from '../utils/logger.js';
import type {
  ApprovalDecision,
  ToolApprovalEvent,
  ToolDeniedEvent,
  ToolEndEvent,
  ToolErrorEvent,
  ToolLimitEvent,
  ToolProgressEvent,
  ToolStartEvent,
} from './types.js';
import type { RunContext } from './run-context.js';

type ToolExecutionEvent =
  | ToolStartEvent
  | ToolProgressEvent
  | ToolEndEvent
  | ToolErrorEvent
  | ToolApprovalEvent
  | ToolDeniedEvent
  | ToolLimitEvent;

const TOOLS_REQUIRING_APPROVAL = ['write_file', 'edit_file'] as const;

/**
 * Executes tool calls and emits streaming tool lifecycle events.
 */
export class AgentToolExecutor {
  private readonly sessionApprovedTools: Set<string>;

  constructor(
    private readonly toolMap: Map<string, StructuredToolInterface>,
    private readonly signal?: AbortSignal,
    private readonly requestToolApproval?: (request: {
      tool: string;
      args: Record<string, unknown>;
    }) => Promise<ApprovalDecision>,
    sessionApprovedTools?: Set<string>,
  ) {
    this.sessionApprovedTools = sessionApprovedTools ?? new Set();
  }

  async *executeAll(
    response: AIMessage,
    ctx: RunContext
  ): AsyncGenerator<ToolExecutionEvent, void> {
    const toolCalls = response.tool_calls!;

    // Parallel execution: when the LLM emits multiple tool calls in one turn,
    // run them all concurrently — mirrors Claude Code's tool execution model.
    // The LLM naturally batches independent calls (e.g. parallel search queries,
    // parallel Agent spawns) in a single assistant message.
    //
    // Exception: skill calls are deduplicated first; if only one remains after
    // dedup, fall through to the fast single-call path.
    if (toolCalls.length > 1) {
      // Filter out duplicate skill calls before deciding on parallel execution
      const dedupedCalls = toolCalls.filter(tc => {
        if (tc.name !== 'skill') return true;
        const skillName = (tc.args as Record<string, unknown>).skill as string;
        return !ctx.scratchpad.hasExecutedSkill(skillName);
      });

      if (dedupedCalls.length > 1) {
        const parallelResults = await Promise.all(
          dedupedCalls.map(tc =>
            this.collectEvents(
              this.executeSingle(tc.name, tc.args as Record<string, unknown>, ctx)
            )
          )
        );
        for (const events of parallelResults) {
          for (const event of events) yield event;
        }
        return;
      }

      // After dedup, only one (or zero) calls remain — fall through to sequential
      for (const tc of dedupedCalls) {
        yield* this.executeSingle(tc.name, tc.args as Record<string, unknown>, ctx);
      }
      return;
    }

    // Single tool call — fast path, no overhead
    const toolCall = toolCalls[0];
    const toolName = toolCall.name;
    const toolArgs = toolCall.args as Record<string, unknown>;

    if (toolName === 'skill') {
      const skillName = toolArgs.skill as string;
      if (ctx.scratchpad.hasExecutedSkill(skillName)) return;
    }

    yield* this.executeSingle(toolName, toolArgs, ctx);
  }

  /** Drain an async generator into an array — used for parallel Agent execution. */
  private async collectEvents(
    gen: AsyncGenerator<ToolExecutionEvent>
  ): Promise<ToolExecutionEvent[]> {
    const events: ToolExecutionEvent[] = [];
    for await (const event of gen) {
      events.push(event);
    }
    return events;
  }

  private async *executeSingle(
    toolName: string,
    toolArgs: Record<string, unknown>,
    ctx: RunContext
  ): AsyncGenerator<ToolExecutionEvent, void> {
    const toolQuery = this.extractQueryFromArgs(toolArgs);

    if (this.requiresApproval(toolName) && !this.sessionApprovedTools.has(toolName)) {
      const decision = (await this.requestToolApproval?.({ tool: toolName, args: toolArgs })) ?? 'deny';
      yield { type: 'tool_approval', tool: toolName, args: toolArgs, approved: decision };
      if (decision === 'deny') {
        yield { type: 'tool_denied', tool: toolName, args: toolArgs };
        return;
      }
      if (decision === 'allow-session') {
        for (const name of TOOLS_REQUIRING_APPROVAL) {
          this.sessionApprovedTools.add(name);
        }
      }
    }

    const limitCheck = ctx.scratchpad.canCallTool(toolName, toolQuery);

    if (limitCheck.warning) {
      yield {
        type: 'tool_limit',
        tool: toolName,
        warning: limitCheck.warning,
        blocked: false,
      };
    }

    const callId = `${toolName}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    logger.debug(`[Tool] → ${toolName}`, toolArgs);
    yield { type: 'tool_start', tool: toolName, args: toolArgs, callId };

    const toolStartTime = Date.now();

    try {
      const tool = this.toolMap.get(toolName);
      if (!tool) {
        const available = Array.from(this.toolMap.keys());
        logger.error(`[Tool executor] tool not found: "${toolName}"`, { available });
        throw new Error(`Tool '${toolName}' not found`);
      }

      // Create a progress channel so subagent tools can stream status updates
      const channel = createProgressChannel();
      const config = {
        metadata: { onProgress: channel.emit },
        ...(this.signal ? { signal: this.signal } : {}),
      };

      // Launch tool invocation -- closes the channel when it settles
      const toolPromise = tool.invoke(toolArgs, config).then(
        (raw) => {
          channel.close();
          return raw;
        },
        (err) => {
          channel.close();
          throw err;
        }
      );

      // Drain progress events in real-time as the tool executes
      for await (const message of channel) {
        yield { type: 'tool_progress', tool: toolName, message, callId } as ToolProgressEvent;
      }

      // Tool has finished -- collect the result
      const rawResult = await toolPromise;
      const result = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
      const duration = Date.now() - toolStartTime;

      logger.debug(`[Tool] ← ${toolName} (${duration}ms)`, {
        resultLength: result.length,
        preview: result.slice(0, 300),
      });
      yield { type: 'tool_end', tool: toolName, args: toolArgs, result, duration, callId };

      // Record the tool call for limit tracking
      ctx.scratchpad.recordToolCall(toolName, toolQuery);

      // Add full tool result to scratchpad (Anthropic-style: no inline summarization)
      ctx.scratchpad.addToolResult(toolName, toolArgs, result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`[Tool executor] ${toolName} threw an exception`, {
        error: errorMessage,
        args: toolArgs,
      });
      yield { type: 'tool_error', tool: toolName, error: errorMessage, callId };

      // Still record the call even on error (counts toward limit)
      ctx.scratchpad.recordToolCall(toolName, toolQuery);

      // Add error to scratchpad
      ctx.scratchpad.addToolResult(toolName, toolArgs, `Error: ${errorMessage}`);
    }
  }

  private extractQueryFromArgs(args: Record<string, unknown>): string | undefined {
    const queryKeys = ['query', 'search', 'question', 'q', 'text', 'input'];

    for (const key of queryKeys) {
      if (typeof args[key] === 'string') {
        return args[key] as string;
      }
    }

    return undefined;
  }

  private requiresApproval(toolName: string): boolean {
    return (TOOLS_REQUIRING_APPROVAL as readonly string[]).includes(toolName);
  }
}
