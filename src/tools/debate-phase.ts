/**
 * debate_phase tool — multi-round adversarial Bull/Bear debate orchestrator.
 *
 * Replaces the instruction-based Phase 3 in trading-research/SKILL.md.
 * Key differences from single-pass SKILL.md debate:
 *
 * 1. Hard routing: rounds are enforced by a for-loop, not LLM instruction-following.
 *    The LLM cannot skip rounds or abbreviate — it must call this tool to get debate output.
 *
 * 2. Isolated context: each debater runs as a separate sub-agent via runSubAgentByName().
 *    Bull only sees analyst reports + Bear's last argument + past bull lessons.
 *    Bear only sees analyst reports + Bull's last argument + past bear lessons.
 *    No "self-debate" where a single LLM writes both sides simultaneously.
 *
 * 3. Memory injection: past lessons from FinancialLessonsStore are retrieved via BM25
 *    and injected into each sub-agent's context before they write their argument.
 *    This creates the compounding learning loop absent from the original design.
 *
 * Pattern: mirrors analyst_phase.ts (Promise.all → sequential round loop,
 * runSubAgentByName, onProgress callbacks from config.metadata).
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { runSubAgentByName } from './skill.js';
import { FinancialLessonsStore, formatLessonsForContext, type LessonRole } from '../memory/lessons.js';

// ── Types ─────────────────────────────────────────────────────────────────────

type DebateEntry = {
  role: 'bull' | 'bear';
  round: number;
  content: string;
};

// ── Context builder ───────────────────────────────────────────────────────────

/**
 * Build the args string forwarded to each debater sub-agent.
 * The sub-agent receives this as "Caller arguments: <args>" appended to its SKILL.md instructions.
 */
function buildDebaterArgs(params: {
  role: 'bull' | 'bear';
  round: number;
  maxRounds: number;
  ticker: string;
  company: string;
  mode: string;
  analystReports: string;
  history: DebateEntry[];
  pastLessonsText: string;
}): string {
  const { role, round, maxRounds, ticker, company, mode, analystReports, history, pastLessonsText } = params;

  const historyText = history.length === 0
    ? '(No prior rounds — this is the opening argument.)'
    : history
        .map((e) => `## ${e.role === 'bull' ? 'Bull' : 'Bear'} Round ${e.round}:\n${e.content}`)
        .join('\n\n');

  return [
    `ticker=${ticker} company=${company} round=${round} maxRounds=${maxRounds} mode=${mode}`,
    '',
    'ANALYST REPORTS:',
    analystReports,
    '',
    'DEBATE HISTORY SO FAR:',
    historyText,
    '',
    pastLessonsText || '(No past lessons for this situation yet.)',
  ].join('\n');
}

// ── Output formatter ──────────────────────────────────────────────────────────

function formatDebateHistory(history: DebateEntry[]): string {
  const lines = ['# Bull vs Bear Debate', ''];

  // Group by round
  const rounds = new Map<number, { bull?: string; bear?: string }>();
  for (const entry of history) {
    const r = rounds.get(entry.round) ?? {};
    r[entry.role] = entry.content;
    rounds.set(entry.round, r);
  }

  for (const [round, { bull, bear }] of Array.from(rounds.entries()).sort((a, b) => a[0] - b[0])) {
    lines.push(`## Round ${round}`);
    lines.push('');
    if (bull) {
      lines.push('### Bull');
      lines.push(bull);
      lines.push('');
    }
    if (bear) {
      lines.push('### Bear');
      lines.push(bear);
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n');
}

// ── Tool ──────────────────────────────────────────────────────────────────────

export const DEBATE_PHASE_DESCRIPTION = `
Run multi-round adversarial Bull/Bear debate with hard round routing and memory injection.

## When to Use

- As Phase 3 in the trading-research skill, after analyst_phase returns all four reports
- When you need a rigorous adversarial debate on a stock before forming a research verdict

## What It Does

Runs N rounds of Bull/Bear debate where each debater is an isolated sub-agent:
- Each sub-agent only sees analyst reports + opponent's last argument + past relevant lessons
- Lessons from FinancialLessonsStore are injected via BM25 similarity search
- Rounds are enforced by hard routing — cannot be skipped
- Returns the full structured debate history ready for the Research Manager synthesis

## Parameters

- **ticker**: all known tickers (e.g. "BIDU 9888.HK")
- **company**: company name
- **analystReports**: full output from analyst_phase tool
- **maxRounds**: number of debate rounds (default 2; use 3 for complex CN ADR or high-uncertainty stocks)
- **mode**: analysis mode — directional | investment | trade
`.trim();

export function createDebatePhaseTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'debate_phase',
    description: 'Run multi-round adversarial Bull/Bear debate with isolated sub-agents and memory injection.',
    schema: z.object({
      ticker: z.string().describe('All known tickers for the company, space-separated'),
      company: z.string().describe('Company name'),
      analystReports: z.string().describe('Combined output from analyst_phase tool'),
      maxRounds: z.number().min(1).max(4).default(2).describe(
        'Number of debate rounds (default 2). Use 3 for CN ADR or high-uncertainty stocks.',
      ),
      mode: z.enum(['directional', 'investment', 'trade']).describe(
        'Analysis mode from Phase 1 intent detection',
      ),
    }),

    func: async (
      { ticker, company, analystReports, maxRounds, mode },
      _runManager,
      config?: RunnableConfig,
    ) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;
      const history: DebateEntry[] = [];

      // Load financial lessons store — may be empty on first run, that is fine
      let store: FinancialLessonsStore | null = null;
      try {
        store = await FinancialLessonsStore.get();
      } catch {
        // Non-fatal: lessons unavailable (e.g. no write access). Debate still runs.
      }

      onProgress?.(`debate_phase: starting ${maxRounds}-round Bull/Bear debate for ${company} (${ticker})`);

      for (let round = 1; round <= maxRounds; round++) {
        // ── Bull speaks ───────────────────────────────────────────────────────
        onProgress?.(`[debate] round ${round}/${maxRounds} — Bull`);

        const bullLessons = store
          ? store.getLessons(analystReports.slice(0, 1500), 'bull', 2)
          : [];
        const bullLessonsText = formatLessonsForContext(bullLessons, 'bull');

        const bullArgs = buildDebaterArgs({
          role: 'bull', round, maxRounds, ticker, company, mode,
          analystReports, history, pastLessonsText: bullLessonsText,
        });

        const bullResult = await runSubAgentByName('debate-bull', bullArgs, model, signal, (msg) => {
          onProgress?.(`[debate:bull:r${round}] ${msg}`);
        });

        history.push({ role: 'bull', round, content: bullResult });
        onProgress?.(`[debate] round ${round}/${maxRounds} — Bull complete`);

        // ── Bear responds ─────────────────────────────────────────────────────
        onProgress?.(`[debate] round ${round}/${maxRounds} — Bear`);

        const bearLessons = store
          ? store.getLessons(analystReports.slice(0, 1500), 'bear', 2)
          : [];
        const bearLessonsText = formatLessonsForContext(bearLessons, 'bear');

        const bearArgs = buildDebaterArgs({
          role: 'bear', round, maxRounds, ticker, company, mode,
          analystReports, history, pastLessonsText: bearLessonsText,
        });

        const bearResult = await runSubAgentByName('debate-bear', bearArgs, model, signal, (msg) => {
          onProgress?.(`[debate:bear:r${round}] ${msg}`);
        });

        history.push({ role: 'bear', round, content: bearResult });
        onProgress?.(`[debate] round ${round}/${maxRounds} — Bear complete`);
      }

      onProgress?.(`debate_phase: all ${maxRounds} rounds complete for ${company}`);
      return formatDebateHistory(history);
    },
  });
}
