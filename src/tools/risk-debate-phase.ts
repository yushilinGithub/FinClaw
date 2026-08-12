/**
 * risk_debate_phase tool — multi-round execution risk debate orchestrator.
 *
 * Replaces the instruction-based Phase 5 in trading-research/SKILL.md.
 * Mirrors ConditionalLogic.should_continue_risk_analysis() from TradingAgents:
 * rotates Aggressive → Conservative → Neutral for N rounds, then Portfolio Manager.
 *
 * The PM sub-agent is invoked once at the end as the final decision authority —
 * not as a prompt instruction to the main agent, but as an isolated sub-agent
 * with its own context containing the full debate history.
 *
 * Pattern: same as debate-phase.ts — hard round routing via for-loop,
 * isolated sub-agents, BM25 memory injection.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { runSubAgentByName } from './skill.js';
import { FinancialLessonsStore, formatLessonsForContext } from '../memory/lessons.js';

// ── Types ─────────────────────────────────────────────────────────────────────

type RiskRole = 'aggressive' | 'conservative' | 'neutral';
const RISK_ROTATION: RiskRole[] = ['aggressive', 'conservative', 'neutral'];

type RiskEntry = {
  role: RiskRole;
  round: number;
  content: string;
};

// ── Context builders ──────────────────────────────────────────────────────────

function buildRiskDebaterArgs(params: {
  role: RiskRole;
  round: number;
  ticker: string;
  company: string;
  stockType: string;
  researchVerdict: string;
  analystReports: string;
  history: RiskEntry[];
  pastLessonsText: string;
}): string {
  const { role, round, ticker, company, stockType, researchVerdict, analystReports, history, pastLessonsText } = params;

  const historyText = history.length === 0
    ? '(No prior risk debate yet — this is the first view.)'
    : history
        .map((e) => `## ${e.role.charAt(0).toUpperCase() + e.role.slice(1)} View (Round ${e.round}):\n${e.content}`)
        .join('\n\n');

  return [
    `ticker=${ticker} company=${company} stockType=${stockType} round=${round} role=${role}`,
    '',
    'RESEARCH VERDICT:',
    researchVerdict,
    '',
    'ANALYST REPORTS:',
    analystReports,
    '',
    'RISK DEBATE HISTORY SO FAR:',
    historyText,
    '',
    pastLessonsText || '(No past lessons for this situation yet.)',
  ].join('\n');
}

function buildPMArgs(params: {
  ticker: string;
  company: string;
  stockType: string;
  researchVerdict: string;
  analystReports: string;
  history: RiskEntry[];
  pastLessonsText: string;
}): string {
  const { ticker, company, stockType, researchVerdict, analystReports, history, pastLessonsText } = params;

  const historyText = history
    .map((e) => `## ${e.role.charAt(0).toUpperCase() + e.role.slice(1)} View (Round ${e.round}):\n${e.content}`)
    .join('\n\n');

  return [
    `ticker=${ticker} company=${company} stockType=${stockType}`,
    '',
    'RESEARCH VERDICT:',
    researchVerdict,
    '',
    'ANALYST REPORTS:',
    analystReports,
    '',
    'RISK DEBATE HISTORY:',
    historyText,
    '',
    pastLessonsText || '(No past lessons for this situation yet.)',
  ].join('\n');
}

// ── Output formatter ──────────────────────────────────────────────────────────

function formatRiskDebate(history: RiskEntry[], pmDecision: string): string {
  const lines = ['# Risk Debate', ''];

  const byRound = new Map<number, RiskEntry[]>();
  for (const entry of history) {
    const arr = byRound.get(entry.round) ?? [];
    arr.push(entry);
    byRound.set(entry.round, arr);
  }

  for (const [round, entries] of Array.from(byRound.entries()).sort((a, b) => a[0] - b[0])) {
    lines.push(`## Round ${round}`);
    lines.push('');
    for (const entry of entries) {
      lines.push(`### ${entry.role.charAt(0).toUpperCase() + entry.role.slice(1)} View`);
      lines.push(entry.content);
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  }

  lines.push('## Portfolio Manager Decision');
  lines.push('');
  lines.push(pmDecision);

  return lines.join('\n');
}

// ── Tool ──────────────────────────────────────────────────────────────────────

export const RISK_DEBATE_PHASE_DESCRIPTION = `
Run multi-round execution risk debate: Aggressive → Conservative → Neutral, then PM decision.

## When to Use

- As Phase 5 in trading-research skill, Trade decision mode only
- After the Research Verdict (Phase 4) is complete
- Provides the position sizing, entry, stop-loss, and monitoring flags

## What It Does

Rotates through three risk sub-agents per round (Aggressive, Conservative, Neutral),
then calls an isolated Portfolio Manager sub-agent to make the final decision.
Each sub-agent sees the full prior debate history and BM25-retrieved past lessons.

## Parameters

- **ticker**: all known tickers
- **company**: company name
- **stockType**: US | CN ADR | HK | A-share (controls mandatory CN ADR risk table)
- **researchVerdict**: full Phase 4 Research Manager verdict
- **analystReports**: Phase 2 analyst_phase output
- **maxRounds**: number of rotation rounds (default 1; use 2 for high-uncertainty situations)
`.trim();

export function createRiskDebatePhaseTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'risk_debate_phase',
    description: 'Run multi-round Aggressive/Conservative/Neutral risk debate then PM synthesis.',
    schema: z.object({
      ticker: z.string().describe('All known tickers for the company, space-separated'),
      company: z.string().describe('Company name'),
      stockType: z.enum(['US', 'CN ADR', 'HK', 'A-share']).describe(
        'Stock classification — controls mandatory CN ADR risk table in Conservative view',
      ),
      researchVerdict: z.string().describe('Full Research Manager verdict from Phase 4'),
      analystReports: z.string().describe('Combined analyst_phase output from Phase 2'),
      maxRounds: z.number().min(1).max(3).default(1).describe(
        'Rotation rounds (default 1). Use 2 for high-uncertainty or contested situations.',
      ),
    }),

    func: async (
      { ticker, company, stockType, researchVerdict, analystReports, maxRounds },
      _runManager,
      config?: RunnableConfig,
    ) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;
      const history: RiskEntry[] = [];

      let store: FinancialLessonsStore | null = null;
      try {
        store = await FinancialLessonsStore.get();
      } catch {
        // Non-fatal
      }

      // Situation query for BM25: blend verdict + analyst summary
      const situationQuery = (researchVerdict + ' ' + analystReports).slice(0, 2000);

      onProgress?.(`risk_debate_phase: starting ${maxRounds}-round risk debate for ${company} (${ticker})`);

      // ── Rotation rounds ──────────────────────────────────────────────────────
      for (let round = 1; round <= maxRounds; round++) {
        for (const role of RISK_ROTATION) {
          onProgress?.(`[risk-debate] round ${round}/${maxRounds} — ${role}`);

          const lessons = store ? store.getLessons(situationQuery, 'pm', 2) : [];
          const lessonsText = formatLessonsForContext(lessons, 'pm');

          const args = buildRiskDebaterArgs({
            role, round, ticker, company, stockType,
            researchVerdict, analystReports, history,
            pastLessonsText: lessonsText,
          });

          const skillName = `risk-${role}`;
          const result = await runSubAgentByName(skillName, args, model, signal, (msg) => {
            onProgress?.(`[risk-debate:${role}:r${round}] ${msg}`);
          });

          history.push({ role, round, content: result });
          onProgress?.(`[risk-debate] round ${round}/${maxRounds} — ${role} complete`);
        }
      }

      // ── Portfolio Manager synthesis ──────────────────────────────────────────
      onProgress?.(`[risk-debate] Portfolio Manager synthesising...`);

      const pmLessons = store ? store.getLessons(situationQuery, 'pm', 2) : [];
      const pmLessonsText = formatLessonsForContext(pmLessons, 'pm');

      const pmArgs = buildPMArgs({
        ticker, company, stockType,
        researchVerdict, analystReports, history,
        pastLessonsText: pmLessonsText,
      });

      const pmDecision = await runSubAgentByName('risk-pm', pmArgs, model, signal, (msg) => {
        onProgress?.(`[risk-debate:pm] ${msg}`);
      });

      onProgress?.(`risk_debate_phase: complete for ${company}`);
      return formatRiskDebate(history, pmDecision);
    },
  });
}
