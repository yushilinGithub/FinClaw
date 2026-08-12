import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { runSubAgentByName } from './skill.js';

/**
 * Rich description for the analyst_phase tool.
 */
export const ANALYST_PHASE_DESCRIPTION = `
Run all four analyst sub-agents (market, sentiment, news/macro, fundamentals) in parallel
and return their combined reports.

## When to Use

- As the data-gathering step in the trading-research skill
- When you need all four analyst perspectives on a stock simultaneously
- Replaces manual Phase 2A + Phase 2B + Phase 3 steps in trading-research

## What It Does

Launches four isolated sub-agents concurrently using Promise.all:
- **analyst-market**: price trend, OHLCV, momentum, analyst consensus (get_sina_stock_info)
- **analyst-sentiment**: investor mood, narrative, retail vs institutional view (chinese_web_search)
- **analyst-news-macro**: sector policy, macro context, catalysts, CN ADR risks (chinese_web_search)
- **analyst-fundamentals**: P/E, P/B, revenue growth, cash flow, peer comparison (get_sina_stock_info)

Each sub-agent runs in an isolated context with restricted tool access.
Returns all four reports combined, ready for the Bull/Bear debate phase.

## Parameters

- **ticker**: all known tickers for the company (e.g. "BIDU 9888.HK" or "600989.SS")
- **company**: company name — Chinese preferred for search accuracy (e.g. "宝丰能源", "百度")
- **stock_type**: classification — US | CN ADR | HK | A-share
- **peers**: comma-separated peer tickers for fundamental comparison (e.g. "601898.SS,600426.SS")
  If omitted, the fundamentals sub-agent will infer appropriate peers.
- **depth**: search depth for web-based analysts — light (2 rounds) | standard (3 rounds) | deep (4 rounds)
  Use "deep" for CN ADR stocks with elevated risk or stocks with significant recent events.
`.trim();

/**
 * Run a single analyst sub-agent and wrap its output with a progress update.
 */
async function runAnalyst(
  skillName: string,
  args: string,
  model: string,
  signal: AbortSignal | undefined,
  onProgress: ((message: string) => void) | undefined,
): Promise<string> {
  const label = skillName.replace('analyst-', '').replace('-', '/');
  onProgress?.(`[analyst:${label}] starting`);
  const result = await runSubAgentByName(skillName, args, model, signal, (msg) => {
    onProgress?.(`[analyst:${label}] ${msg}`);
  });
  onProgress?.(`[analyst:${label}] complete`);
  return result;
}

/**
 * Create the analyst_phase tool bound to a specific model.
 *
 * Runs all four analyst sub-agents (market, sentiment, news/macro, fundamentals)
 * concurrently using Promise.all — inspired by Claude Code's toolOrchestration
 * bounded-concurrency pattern. Each sub-agent is isolated with its own context,
 * restricted tool set, and system prompt.
 *
 * @param model  - LLM model identifier forwarded to each sub-agent
 * @param signal - Optional abort signal forwarded to all sub-agents
 */
export function createAnalystPhaseTool(model: string, signal?: AbortSignal): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'analyst_phase',
    description: 'Run all four analyst sub-agents in parallel and return their combined reports.',
    schema: z.object({
      ticker: z.string().describe(
        'All known tickers for the company, space-separated (e.g. "BIDU 9888.HK" or "600989.SS")',
      ),
      company: z.string().describe(
        'Company name — Chinese preferred for web search accuracy (e.g. "宝丰能源", "百度", "英伟达")',
      ),
      stock_type: z.enum(['US', 'CN ADR', 'HK', 'A-share']).describe(
        'Stock classification from Phase 1',
      ),
      peers: z.string().optional().describe(
        'Comma-separated peer tickers for fundamental comparison (e.g. "601898.SS,600426.SS"). ' +
        'If omitted, the fundamentals analyst will infer appropriate peers.',
      ),
      depth: z.enum(['light', 'standard', 'deep']).default('standard').describe(
        'Search depth for web-based analysts (sentiment + news/macro). ' +
        'Use "deep" for CN ADR stocks or when significant recent events warrant more research.',
      ),
    }),
    func: async ({ ticker, company, stock_type, peers, depth }, _runManager, config?: RunnableConfig) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;

      // Build unified args string forwarded to all four sub-agents.
      // Each sub-agent parses only the fields it needs.
      const args = [
        `ticker=${ticker}`,
        `company=${company}`,
        `type=${stock_type}`,
        `depth=${depth}`,
        peers ? `peers=${peers}` : '',
      ]
        .filter(Boolean)
        .join(' ');

      onProgress?.(`analyst_phase: launching 4 analysts in parallel for ${company} (${ticker})`);

      // Launch all four analysts concurrently — Claude Code's Promise.all pattern.
      // Each runs in its own isolated Agent context with restricted tool access.
      const [marketReport, sentimentReport, newsReport, fundamentalsReport] = await Promise.all([
        runAnalyst('analyst-market',       args, model, signal, onProgress),
        runAnalyst('analyst-sentiment',    args, model, signal, onProgress),
        runAnalyst('analyst-news-macro',   args, model, signal, onProgress),
        runAnalyst('analyst-fundamentals', args, model, signal, onProgress),
      ]);

      onProgress?.(`analyst_phase: all 4 analysts complete`);

      return [
        `# Analyst Phase Reports: ${company} (${ticker})`,
        `*Four sub-agents ran in parallel — market · sentiment · news/macro · fundamentals*`,
        '',
        marketReport,
        '',
        '---',
        '',
        sentimentReport,
        '',
        '---',
        '',
        newsReport,
        '',
        '---',
        '',
        fundamentalsReport,
      ].join('\n');
    },
  });
}
