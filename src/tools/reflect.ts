/**
 * reflect_and_learn tool — post-analysis reflection and lesson extraction.
 *
 * This is the compounding engine: after every completed trading-research analysis,
 * this tool extracts structured lessons (one per role: bull, bear, pm) and persists
 * them to FinancialLessonsStore. Future debate_phase and risk_debate_phase runs
 * retrieve these lessons via BM25 and inject them into each debater's context.
 *
 * Inspired by TradingAgents' Reflector class (graph/reflection.py), but improved:
 * - Persistent (SQLite) vs. in-memory only in TradingAgents
 * - Bull and bear lessons extracted in parallel via Promise.all
 * - Situation summary condensed to ~400 tokens to keep BM25 retrieval focused
 *
 * The lesson prompt forces the LLM to answer a specific question about what each
 * role got right or wrong — not a general summary, but a targeted learning.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { callLlm } from '../model/llm.js';
import { FinancialLessonsStore, type LessonRole } from '../memory/lessons.js';

// ── Lesson extraction ─────────────────────────────────────────────────────────

const REFLECTION_SYSTEM_PROMPT = `You are a financial analysis reviewer tasked with extracting concise, actionable lessons from completed investment research.

Given a completed analysis, a debate history, and objective analyst reports, extract a single lesson that answers the provided question.

Rules:
- The lesson must be concrete and specific — cite actual data points from the analysis.
- It must be actionable: "When X, do Y" or "When X appears, watch for Y".
- It must be reusable: written so it could help a future analysis of a similar situation.
- Maximum 150 tokens. No preamble, no commentary — just the lesson itself.`;

async function extractLesson(params: {
  role: LessonRole;
  history: string;
  situation: string;
  question: string;
  verdict: string;
  model: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { role, history, situation, question, verdict, model, signal } = params;

  const prompt = [
    `## Final Verdict`,
    verdict,
    '',
    `## Analysis / Debate History (${role} perspective)`,
    // Truncate debate history to keep prompt focused
    history.slice(0, 3000),
    '',
    `## Objective Market Context (Analyst Reports)`,
    situation.slice(0, 1200),
    '',
    `## Question to answer`,
    question,
    '',
    `Write one concise lesson (≤150 tokens) that answers the question above.`,
    `Make it specific, actionable, and reusable for future similar analyses.`,
  ].join('\n');

  try {
    const { response } = await callLlm(prompt, {
      model,
      systemPrompt: REFLECTION_SYSTEM_PROMPT,
      signal,
    });
    const text = typeof response === 'string'
      ? response
      : (response as { content?: string }).content ?? '';
    return text.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Condense analyst reports to a ~400-token situation summary for BM25 indexing.
 * The summary must capture the key market context without the full detail.
 */
function buildSituationSummary(analystReports: string): string {
  // Extract key signal lines — headings and **Signal:** lines are most informative
  const lines = analystReports.split('\n');
  const keyLines = lines.filter((line) =>
    line.startsWith('##') ||
    line.startsWith('**Signal') ||
    line.startsWith('**Technical read') ||
    line.startsWith('**Peer verdict') ||
    line.startsWith('- Start price') ||
    line.startsWith('- Trend') ||
    line.includes('Signal:') ||
    line.includes('Bullish') ||
    line.includes('Bearish') ||
    line.includes('Neutral'),
  );

  const summary = keyLines.join('\n').slice(0, 2000);
  return summary || analystReports.slice(0, 2000);
}

// ── Tool ──────────────────────────────────────────────────────────────────────

export const REFLECT_TOOL_DESCRIPTION = `
Extract lessons from completed analysis and persist to financial memory for future debates.

## When to Use

- After Phase 6 output is complete (always call for Trade decision mode)
- After Phase 4 for Directional and Investment thesis mode (recommended)
- Provides the compounding learning edge: each analysis improves future ones

## What It Does

Extracts one lesson per role (bull, bear, PM if trade mode) via parallel LLM calls.
Lessons are stored in FinancialLessonsStore (SQLite, persistent across sessions).
Future debate_phase and risk_debate_phase tools retrieve these lessons via BM25
and inject them into each debater's context before they write their arguments.

## Parameters

- **ticker**: primary ticker
- **company**: company name
- **verdict**: final rating/verdict from Phase 6 (e.g. "Hold — cautiously bearish")
- **debateHistory**: full debate_phase output from Phase 3
- **riskHistory**: risk_debate_phase output from Phase 5 (trade mode only)
- **analystReports**: analyst_phase output from Phase 2
`.trim();

export function createReflectTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'reflect_and_learn',
    description: 'Extract lessons from completed analysis and store in financial memory for future debates.',
    schema: z.object({
      ticker: z.string().describe('Primary ticker symbol'),
      company: z.string().describe('Company name'),
      verdict: z.string().describe(
        'Final verdict from Phase 6 — e.g. "Hold — cautiously bearish" or "Buy — Starter position"',
      ),
      debateHistory: z.string().describe('Full debate_phase output from Phase 3'),
      riskHistory: z.string().optional().describe(
        'Full risk_debate_phase output from Phase 5 (trade mode only)',
      ),
      analystReports: z.string().describe('Combined analyst_phase output from Phase 2'),
    }),

    func: async ({ ticker, company, verdict, debateHistory, riskHistory, analystReports }) => {
      // Build a condensed situation description for BM25 indexing
      const situation = buildSituationSummary(analystReports);

      // Define extraction tasks per role
      type ExtractionTask = {
        role: LessonRole;
        history: string;
        question: string;
      };

      const tasks: ExtractionTask[] = [
        {
          role: 'bull',
          history: debateHistory,
          question: `Looking at the bull arguments in this debate and the final verdict of "${verdict}", ` +
            `what should the bull perspective have weighted more heavily or argued differently? ` +
            `What specific signal or data point was the most important driver of the final verdict?`,
        },
        {
          role: 'bear',
          history: debateHistory,
          question: `Looking at the bear arguments in this debate and the final verdict of "${verdict}", ` +
            `what risk did the bear raise that proved most material? ` +
            `Or, what risk did the bear underweight that should have received more attention?`,
        },
      ];

      if (riskHistory) {
        tasks.push({
          role: 'pm',
          history: riskHistory,
          question: `Looking at the risk debate and the Portfolio Manager's decision (verdict: "${verdict}"), ` +
            `what was the single most important factor in the sizing and entry decision? ` +
            `What would a future PM need to know when facing a similar situation?`,
        });
      }

      // Extract all lessons in parallel
      const lessonResults = await Promise.all(
        tasks.map((task) =>
          extractLesson({
            role: task.role,
            history: task.history,
            situation,
            question: task.question,
            verdict,
            model,
            signal,
          }),
        ),
      );

      // Persist to FinancialLessonsStore
      let store: FinancialLessonsStore | null = null;
      let storeError: string | null = null;
      try {
        store = await FinancialLessonsStore.get();
      } catch (e) {
        storeError = e instanceof Error ? e.message : String(e);
      }

      let stored = 0;
      if (store) {
        for (const [i, lesson] of lessonResults.entries()) {
          if (lesson) {
            store.addLesson({
              ticker,
              company,
              role: tasks[i]!.role,
              situation,
              lesson,
              verdict,
            });
            stored++;
          }
        }
      }

      // Return summary for the main agent's awareness
      const lines = [
        `## Reflection Complete — ${company} (${ticker})`,
        '',
        `**Verdict stored:** ${verdict}`,
        `**Lessons extracted:** ${lessonResults.filter(Boolean).length}`,
        `**Lessons persisted:** ${stored}`,
        storeError ? `**Storage warning:** ${storeError}` : '',
        '',
      ];

      for (const [i, lesson] of lessonResults.entries()) {
        if (lesson) {
          lines.push(`### ${tasks[i]!.role.charAt(0).toUpperCase() + tasks[i]!.role.slice(1)} lesson`);
          lines.push(lesson);
          lines.push('');
        }
      }

      lines.push(
        `*These lessons will be automatically injected into future debate_phase and ` +
        `risk_debate_phase calls for similar market situations.*`,
      );

      return lines.filter((l) => l !== undefined).join('\n');
    },
  });
}
