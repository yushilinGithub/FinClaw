import { StructuredToolInterface } from '@langchain/core/tools';
import { createGetFinancials, createGetMarketData, createReadFilings, createScreenStocks, getSinaStockInfo, SINA_STOCK_DESCRIPTION, baiduStockFlow, BAIDU_STOCK_FLOW_DESCRIPTION, cctvNewsTool, CCTV_NEWS_DESCRIPTION, macroCalendarTool, MACRO_CALENDAR_DESCRIPTION, unlockRiskTool, UNLOCK_RISK_DESCRIPTION, cninfoAnnouncementsTool, CNINFO_DESCRIPTION, sinaScreener, SINA_SCREENER_DESCRIPTION } from './finance/index.js';
import { exaSearch, perplexitySearch, tavilySearch, WEB_SEARCH_DESCRIPTION, chineseWebSearchTool, CHINESE_WEB_SEARCH_DESCRIPTION, xSearchTool, X_SEARCH_DESCRIPTION } from './search/index.js';
import { createSkillTool, SKILL_TOOL_DESCRIPTION } from './skill.js';
import { createAgentTool, AGENT_TOOL_NAME } from './agent-tool.js';
import { listAgentDefinitions } from '../agents/loadAgents.js';
import { webFetchTool, WEB_FETCH_DESCRIPTION } from './fetch/web-fetch.js';
import { browserTool, BROWSER_DESCRIPTION } from './browser/browser.js';
import { readFileTool, READ_FILE_DESCRIPTION } from './filesystem/read-file.js';
import { writeFileTool, WRITE_FILE_DESCRIPTION } from './filesystem/write-file.js';
import { editFileTool, EDIT_FILE_DESCRIPTION } from './filesystem/edit-file.js';
import { GET_FINANCIALS_DESCRIPTION } from './finance/get-financials.js';
import { GET_MARKET_DATA_DESCRIPTION } from './finance/get-market-data.js';
import { READ_FILINGS_DESCRIPTION } from './finance/read-filings.js';
import { SCREEN_STOCKS_DESCRIPTION } from './finance/screen-stocks.js';
import { heartbeatTool, HEARTBEAT_TOOL_DESCRIPTION } from './heartbeat/heartbeat-tool.js';
import { memoryGetTool, MEMORY_GET_DESCRIPTION, memorySearchTool, MEMORY_SEARCH_DESCRIPTION, memoryUpdateTool, MEMORY_UPDATE_DESCRIPTION } from './memory/index.js';
import { discoverSkills } from '../skills/index.js';
import { createAnalystPhaseTool, ANALYST_PHASE_DESCRIPTION } from './analyst-phase.js';
import { createDebatePhaseTool, DEBATE_PHASE_DESCRIPTION } from './debate-phase.js';
import { createRiskDebatePhaseTool, RISK_DEBATE_PHASE_DESCRIPTION } from './risk-debate-phase.js';
import { createReflectTool, REFLECT_TOOL_DESCRIPTION } from './reflect.js';
import { govPolicyTool, GOV_POLICY_DESCRIPTION } from './macro/gov-policy.js';
import { sendFeishuTool, SEND_FEISHU_DESCRIPTION } from './notify/feishu.js';
import {
  getPortfolioTool, GET_PORTFOLIO_DESCRIPTION,
  updatePortfolioTool, UPDATE_PORTFOLIO_DESCRIPTION,
  calcPositionSizeTool, CALC_POSITION_SIZE_DESCRIPTION,
  checkT1Tool, CHECK_T1_DESCRIPTION,
  calcPortfolioMetricsTool, CALC_PORTFOLIO_METRICS_DESCRIPTION,
  checkStopLossTool, CHECK_STOP_LOSS_DESCRIPTION,
  calcTradeCostTool, CALC_TRADE_COST_DESCRIPTION,
  xtquantLiveTool, XTQUANT_LIVE_DESCRIPTION,
} from './portfolio/index.js';
import { requestTradeApprovalTool, REQUEST_APPROVAL_DESCRIPTION } from './portfolio/request-approval.js';
import { auditLogTool, AUDIT_LOG_DESCRIPTION } from './portfolio/audit-log.js';
import { trackSkippedTradeTool, TRACK_SKIPPED_TRADE_DESCRIPTION } from './portfolio/skipped-trades.js';
import { computeAllocationFactsTool, COMPUTE_ALLOCATION_FACTS_DESCRIPTION } from './portfolio/allocation-facts.js';
import { applyAllocationFloorsTool, APPLY_ALLOCATION_FLOORS_DESCRIPTION } from './portfolio/allocation-floors.js';
import { computeTrailingStopTool, COMPUTE_TRAILING_STOP_DESCRIPTION } from './portfolio/trailing-stop.js';
import { evaluateSkippedTradesTool, EVALUATE_SKIPPED_TRADES_DESCRIPTION } from './portfolio/evaluate-skipped-trades.js';
import { emitDecisionTool, EMIT_DECISION_DESCRIPTION, readDecisionTool, READ_DECISION_DESCRIPTION, listDecisionsTool, LIST_DECISIONS_DESCRIPTION } from './decisions/index.js';
import {
  emitVerdictTool, EMIT_VERDICT_DESCRIPTION,
  applyBuyDecisionGateTool, APPLY_BUY_DECISION_GATE_DESCRIPTION,
  frontGateScreenTool, FRONT_GATE_DESCRIPTION,
} from './research/index.js';

/**
 * A registered tool with its rich description for system prompt injection.
 */
export interface RegisteredTool {
  /** Tool name (must match the tool's name property) */
  name: string;
  /** The actual tool instance */
  tool: StructuredToolInterface;
  /** Rich description for system prompt (includes when to use, when not to use, etc.) */
  description: string;
}

/**
 * Get all registered tools with their descriptions.
 * Conditionally includes tools based on environment configuration.
 *
 * @param model - The model name (needed for tools that require model-specific configuration)
 * @returns Array of registered tools
 */
export function getToolRegistry(model: string): RegisteredTool[] {
  const tools: RegisteredTool[] = [
    {
      name: 'get_financials',
      tool: createGetFinancials(model),
      description: GET_FINANCIALS_DESCRIPTION,
    },
    {
      name: 'get_market_data',
      tool: createGetMarketData(model),
      description: GET_MARKET_DATA_DESCRIPTION,
    },
    {
      name: 'read_filings',
      tool: createReadFilings(model),
      description: READ_FILINGS_DESCRIPTION,
    },
    {
      name: 'stock_screener',
      tool: createScreenStocks(model),
      description: SCREEN_STOCKS_DESCRIPTION,
    },
    {
      name: 'web_fetch',
      tool: webFetchTool,
      description: WEB_FETCH_DESCRIPTION,
    },
    {
      name: 'browser',
      tool: browserTool,
      description: BROWSER_DESCRIPTION,
    },
    {
      name: 'read_file',
      tool: readFileTool,
      description: READ_FILE_DESCRIPTION,
    },
    {
      name: 'write_file',
      tool: writeFileTool,
      description: WRITE_FILE_DESCRIPTION,
    },
    {
      name: 'edit_file',
      tool: editFileTool,
      description: EDIT_FILE_DESCRIPTION,
    },
    {
      name: 'heartbeat',
      tool: heartbeatTool,
      description: HEARTBEAT_TOOL_DESCRIPTION,
    },
    {
      name: 'memory_search',
      tool: memorySearchTool,
      description: MEMORY_SEARCH_DESCRIPTION,
    },
    {
      name: 'memory_get',
      tool: memoryGetTool,
      description: MEMORY_GET_DESCRIPTION,
    },
    {
      name: 'memory_update',
      tool: memoryUpdateTool,
      description: MEMORY_UPDATE_DESCRIPTION,
    },
  ];

  // Sina Finance — always available, no API key required, preferred for CN/HK stocks
  tools.push({
    name: 'get_sina_stock_info',
    tool: getSinaStockInfo,
    description: SINA_STOCK_DESCRIPTION,
  });

  // Sina Finance screener — P/E, P/B, turnover, change bulk screen, no API key required
  tools.push({
    name: 'sina_screener',
    tool: sinaScreener,
    description: SINA_SCREENER_DESCRIPTION,
  });

  // Baidu Finance fund flow — always available, A-shares only, no API key required
  tools.push({
    name: 'baidu_stock_flow',
    tool: baiduStockFlow,
    description: BAIDU_STOCK_FLOW_DESCRIPTION,
  });

  // CCTV 新闻联播 — always available, policy intelligence, no API key required
  tools.push({
    name: 'cctv_news',
    tool: cctvNewsTool,
    description: CCTV_NEWS_DESCRIPTION,
  });

  // Macro economic calendar — always available, no API key required
  tools.push({
    name: 'macro_calendar',
    tool: macroCalendarTool,
    description: MACRO_CALENDAR_DESCRIPTION,
  });

  // Restriction unlock risk — always available, no API key required
  tools.push({
    name: 'unlock_risk',
    tool: unlockRiskTool,
    description: UNLOCK_RISK_DESCRIPTION,
  });

  // CNINFO official filings — always available, no API key required, A-shares only
  tools.push({
    name: 'get_cninfo_announcements',
    tool: cninfoAnnouncementsTool,
    description: CNINFO_DESCRIPTION,
  });

  // Gov.cn State Council policy channel — always available, no API key required
  tools.push({
    name: 'get_gov_policy',
    tool: govPolicyTool,
    description: GOV_POLICY_DESCRIPTION,
  });

  // Research gating tools — deterministic rule engines for stock-selection
  // and structured-output emitter for trading-research-brief.
  tools.push(
    { name: 'front_gate_screen',       tool: frontGateScreenTool,        description: FRONT_GATE_DESCRIPTION },
    { name: 'apply_buy_decision_gate', tool: applyBuyDecisionGateTool,   description: APPLY_BUY_DECISION_GATE_DESCRIPTION },
    { name: 'emit_verdict',            tool: emitVerdictTool,            description: EMIT_VERDICT_DESCRIPTION },
  );

  // Portfolio management tools — always available
  tools.push(
    { name: 'get_portfolio',          tool: getPortfolioTool,           description: GET_PORTFOLIO_DESCRIPTION },
    { name: 'update_portfolio',       tool: updatePortfolioTool,        description: UPDATE_PORTFOLIO_DESCRIPTION },
    { name: 'calc_position_size',     tool: calcPositionSizeTool,       description: CALC_POSITION_SIZE_DESCRIPTION },
    { name: 'check_t1',               tool: checkT1Tool,                description: CHECK_T1_DESCRIPTION },
    { name: 'calc_portfolio_metrics', tool: calcPortfolioMetricsTool,   description: CALC_PORTFOLIO_METRICS_DESCRIPTION },
    { name: 'check_stop_loss',        tool: checkStopLossTool,          description: CHECK_STOP_LOSS_DESCRIPTION },
    { name: 'calc_trade_cost',        tool: calcTradeCostTool,          description: CALC_TRADE_COST_DESCRIPTION },
    { name: 'xtquant_live',             tool: xtquantLiveTool,              description: XTQUANT_LIVE_DESCRIPTION },
    { name: 'request_trade_approval',  tool: requestTradeApprovalTool,     description: REQUEST_APPROVAL_DESCRIPTION },
    { name: 'audit_log',               tool: auditLogTool,                 description: AUDIT_LOG_DESCRIPTION },
    { name: 'track_skipped_trade',        tool: trackSkippedTradeTool,           description: TRACK_SKIPPED_TRADE_DESCRIPTION },
    { name: 'compute_allocation_facts',   tool: computeAllocationFactsTool,      description: COMPUTE_ALLOCATION_FACTS_DESCRIPTION },
    { name: 'apply_allocation_floors',    tool: applyAllocationFloorsTool,       description: APPLY_ALLOCATION_FLOORS_DESCRIPTION },
    { name: 'compute_trailing_stop',      tool: computeTrailingStopTool,         description: COMPUTE_TRAILING_STOP_DESCRIPTION },
    { name: 'evaluate_skipped_trades',   tool: evaluateSkippedTradesTool,       description: EVALUATE_SKIPPED_TRADES_DESCRIPTION },
    { name: 'emit_decision',              tool: emitDecisionTool,                description: EMIT_DECISION_DESCRIPTION },
    { name: 'read_decision',              tool: readDecisionTool,                description: READ_DECISION_DESCRIPTION },
    { name: 'list_decisions',             tool: listDecisionsTool,               description: LIST_DECISIONS_DESCRIPTION },
    { name: 'send_feishu',             tool: sendFeishuTool,               description: SEND_FEISHU_DESCRIPTION },
  );

  // Chinese search tools — always available, no API key required
  tools.push(
    { name: 'chinese_web_search', tool: chineseWebSearchTool, description: CHINESE_WEB_SEARCH_DESCRIPTION },
  );

  // Include web_search if Exa, Perplexity, or Tavily API key is configured (Exa → Perplexity → Tavily)
  if (process.env.EXASEARCH_API_KEY) {
    tools.push({
      name: 'web_search',
      tool: exaSearch,
      description: WEB_SEARCH_DESCRIPTION,
    });
  } else if (process.env.PERPLEXITY_API_KEY) {
    tools.push({
      name: 'web_search',
      tool: perplexitySearch,
      description: WEB_SEARCH_DESCRIPTION,
    });
  } else if (process.env.TAVILY_API_KEY) {
    tools.push({
      name: 'web_search',
      tool: tavilySearch,
      description: WEB_SEARCH_DESCRIPTION,
    });
  }

  // Include x_search if X Bearer Token is configured
  if (process.env.X_BEARER_TOKEN) {
    tools.push({
      name: 'x_search',
      tool: xSearchTool,
      description: X_SEARCH_DESCRIPTION,
    });
  }

  // Orchestration tools — always available (used by trading-research skill)
  tools.push(
    {
      name: 'analyst_phase',
      tool: createAnalystPhaseTool(model),
      description: ANALYST_PHASE_DESCRIPTION,
    },
    {
      name: 'debate_phase',
      tool: createDebatePhaseTool(model),
      description: DEBATE_PHASE_DESCRIPTION,
    },
    {
      name: 'risk_debate_phase',
      tool: createRiskDebatePhaseTool(model),
      description: RISK_DEBATE_PHASE_DESCRIPTION,
    },
    {
      name: 'reflect_and_learn',
      tool: createReflectTool(model),
      description: REFLECT_TOOL_DESCRIPTION,
    },
  );

  // Include skill tool if any skills are available
  const availableSkills = discoverSkills();
  if (availableSkills.length > 0) {
    tools.push({
      name: 'skill',
      tool: createSkillTool(model),
      description: SKILL_TOOL_DESCRIPTION,
    });
  }

  // Agent tool: Claude Code-style sub-agent spawning.
  // Only included when agent definitions exist in agents/ directory.
  const agentDefs = listAgentDefinitions();
  if (agentDefs.length > 0) {
    const agentTool = createAgentTool(model, undefined);
    tools.push({
      name: AGENT_TOOL_NAME,
      tool: agentTool,
      description: agentTool.description,
    });
  }

  return tools;
}

/**
 * Get just the tool instances for binding to the LLM.
 *
 * @param model - The model name
 * @returns Array of tool instances
 */
export function getTools(model: string): StructuredToolInterface[] {
  return getToolRegistry(model).map((t) => t.tool);
}

/**
 * Build the tool descriptions section for the system prompt.
 * Formats each tool's rich description with a header.
 *
 * @param model - The model name
 * @returns Formatted string with all tool descriptions
 */
export function buildToolDescriptions(model: string): string {
  return getToolRegistry(model)
    .map((t) => `### ${t.name}\n\n${t.description}`)
    .join('\n\n');
}
