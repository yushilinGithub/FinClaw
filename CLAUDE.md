# FinClaw - Project Reference

## What This Is

FinClaw is an autonomous financial research agent. It takes complex financial questions, decomposes them into structured research steps, executes tools with real-time market data, runs adversarial Bull/Bear debates, and learns from past analyses. It supports CLI (TUI), Web API (SSE streaming), and WhatsApp gateway channels.

## Runtime

- **Language**: TypeScript
- **Runtime**: Bun (primary), Node.js compatible
- **Default LLM**: DeepSeek v3.2 via Volcano Engine (China-accessible)
- **Other providers**: Anthropic, OpenAI, Google, Ollama, xAI, Moonshot, OpenRouter

## Quick Start

```bash
bun install
bun start                # CLI TUI (interactive)
bun run server           # HTTP API on :3001 (SSE streaming)
cd frontend && npm dev   # Next.js UI on :3000
docker compose up        # Full stack
```

## Directory Layout

```
src/
  agent/          # Core agent loop, event streaming, context management
  skills/         # Domain workflow instructions (SKILL.md files)
  tools/          # Executable tools available to the agent
  memory/         # SQLite FTS5 + vector embeddings, lessons store
  agents/         # Project-level agent definitions (.md files)
  utils/          # Logging, caching, token counting, model resolution
  cli.ts          # TUI entry point
  server.ts       # HTTP/SSE API server
  providers.ts    # LLM provider routing
  index.tsx       # Main entry (spawns CLI)

agents/           # Project-level agent .md files (loaded at runtime)
frontend/         # Next.js web UI
.finclaw/         # Runtime data: memory/, skills/, scratchpad/, HEARTBEAT.md
SOUL.md           # Agent identity/philosophy injected into system prompt
```

## Core Architecture

### Agent Loop (`src/agent/agent.ts`)

1. Build system prompt: tools + skills + SOUL.md + memory context
2. Loop until `maxIterations`:
   - Stream LLM response
   - No tool calls → emit `done`, return answer
   - Tool calls → execute in parallel → append results to scratchpad
   - Manage context: clear oldest results on overflow, flush to memory if needed
3. Max iterations → emit `timeout`

### Skills (`src/skills/`)

Markdown files (`SKILL.md`) with YAML frontmatter + instructions body.

Two modes:
- `subagent: false` — skill tool returns instructions; main agent reads and follows them
- `subagent: true` — skill tool spawns isolated child agent with restricted tools, returns structured output

Discovery: built-in skills in `src/skills/`, project-level overrides in `.finclaw/skills/` and `agents/`.

Key metadata fields: `name`, `description`, `triggers[]`, `subagent`, `tools[]`, `maxTurns`, `outputKey`.

### Tools (`src/tools/`)

All tools registered via `getToolRegistry(model)` → `RegisteredTool[]`.

Tool categories:
- **Finance**: `get_sina_stock_info` (CN/HK/US, no API key — returns price, OHLCV, session candle, daily limits, EOD order book imbalance, news, financials), `sina_screener` (bulk A-share screen by P/E / P/B / turnover / change, no API key — replaces eastmoney_screener), `baidu_stock_flow` (A-share 15d/15w fund flow, margin balance MoM, news — no API key), `get_financials`, `get_market_data`, `screen_stocks`, `read_filings`, `earnings`, `crypto`, `indicators`
- **Search**: `web_search` (Exa/Perplexity/Tavily), `chinese_web_search`, `weibo_search`, `x_search`
- **Browser**: Playwright snapshots + click navigation
- **Fetch**: HTTP GET with markdown conversion + response caching
- **Filesystem**: `read_file`, `write_file`, `edit_file` (sandbox: `.finclaw/` only, approval required for writes)
- **Memory**: `memory_search`, `memory_get`, `memory_update`
- **Orchestration**: `skill`, `agent`, `debate_phase`, `risk_debate_phase`, `reflect_and_learn`

### Memory System (`src/memory/`)

- **Store**: SQLite (`better-sqlite3`) with FTS5 for full-text search
- **Files**: `.finclaw/memory/*.md` — auto-indexed and chunked (400-token chunks, 80-token overlap)
- **Embeddings**: OpenAI / Gemini / Ollama (auto-detected from env)
- **Retrieval**: Hybrid BM25 + vector search
- **Lessons store** (`src/memory/lessons.ts`): Per-ticker/role outcome-based learning, injected into Bull/Bear debaters before they write arguments

### Stock Selection Pipeline (`src/skills/stock-selection/`)

Triggered by queries like "选股", "筛选股票", "scan the market", "find stocks to buy". Five-phase pipeline:

1. **Market Scan** — `market-scanner` agent: CSI 300 regime detection (bull/bear/range/rotation) + sector fund flow ranking + 20–50 A-share candidates
2. **Regime Filter** — `get_sina_stock_info` on candidates: SMA50/RSI/P/B gates per regime, narrows to 10–15
3. **Catalyst Scoring** — parallel `catalyst-checker` agents (one per stock): 4-signal score (fund flow 15d + weekly + margin MoM + EOD order book)
4. **Curation** — Research Manager trims to 3–5 finalists by conviction
5. **Hand-off** — Offers to run `trading-research` on all finalists

Key agents:
- `agents/market-scanner.md` — regime + sectors + candidates (tools: `sina_screener`, `get_sina_stock_info`)
- `agents/catalyst-checker.md` — 4-signal 0–4 scorer (tools: `baidu_stock_flow`, `get_sina_stock_info`)

### `get_sina_stock_info` — `priceinfo` signals

The Weibo `zhisoustock.json` API returns a `priceinfo` block with three high-value derived fields added to every stock result:

| Field | Contents |
|---|---|
| `session` | Today's OHLC, gap% vs prev close, `candle_position_pct` (0%=bearish/100%=bullish), amplitude, quote timestamp |
| `limits` | `upstop` / `downstop` (daily circuit breakers), distance% from current price, `asymmetry_ratio`, `at_limit` flag |
| `book` | EOD L2 order book: `bid_shares`, `ask_shares`, `imbalance_ratio`, `signal` (STRONG_ACCUMULATION / BUY_PRESSURE / BALANCED / SELL_PRESSURE / STRONG_DISTRIBUTION), 5-level bid/ask ladder |

`book.imbalance_ratio > 2.5` = institutional accumulation at close — unique microstructure signal not available from Eastmoney or Baidu.

### Debate Orchestration

`debate_phase` tool spawns parallel sub-agents:
- Bull debater (`src/skills/debate-bull/`)
- Bear debater (`src/skills/debate-bear/`)
- Risk Conservative/Neutral/Aggressive debaters (`src/skills/risk-*/`)
- PM debater for position sizing (`src/skills/risk-pm/`)

Each debater receives relevant lessons from the lessons store + shared analyst context.

### Skill-Aware Routing (`src/agent/prompts.ts`)

If the user query matches a skill's `triggers[]`, the system prompt prepends a directive to call the skill tool first. Skills can nest (a skill can invoke another skill as a sub-agent step).

## Key Files to Read First

| File | Why |
|------|-----|
| `src/agent/agent.ts` | Main agent loop, event types, context management |
| `src/agent/types.ts` | `AgentConfig`, `AgentEvent` union type |
| `src/agent/prompts.ts` | System prompt builder, skill trigger logic |
| `src/tools/registry.ts` | Tool registration and system prompt injection |
| `src/skills/loader.ts` | SKILL.md parsing (YAML frontmatter + body) |
| `src/skills/types.ts` | `Skill`, `SkillMetadata` interfaces |
| `src/tools/skill.ts` | Skill tool execution (sub-agent spawning logic) |
| `src/tools/finance/sina-stock.ts` | Sina Finance API — price, OHLCV, session/limits/book from priceinfo |
| `src/tools/finance/sina-screener.ts` | A-share bulk screener by P/E, P/B, turnover, change (Sina Finance) |
| `src/tools/finance/baidu-stock-flow.ts` | A-share fund flow 15d/15w, margin balance (Baidu Finance) |
| `src/skills/stock-selection/SKILL.md` | 5-phase A-share stock selection pipeline |
| `agents/market-scanner.md` | Regime detection + sector scan + candidate generation |
| `agents/catalyst-checker.md` | 4-signal catalyst scorer (fund flow + margin + order book) |
| `src/memory/lessons.ts` | Financial lessons store |

## Configuration

**`.env` (required)**
```
# LLM provider (at least one)
DEEPSEEK_API_KEY=...
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...

# Finance data
FINANCIAL_DATASETS_API_KEY=...

# Search
EXASEARCH_API_KEY=...

# Optional
X_BEARER_TOKEN=...
LANGSMITH_API_KEY=...
```

**`SOUL.md`** — Agent identity and investment philosophy. Injected into every system prompt. Optional (has default fallback).

**`docker-compose.yml`** — Backend (Bun, :3001) + Frontend (Node.js, :3000), mounts `.finclaw/` as persistent volume.

## China Deployment Notes

- Default provider DeepSeek is accessible from mainland China
- Docker image uses npmmirror (Taobao) registry
- Docker image uses system Chromium (avoids blocked googleapis.com download)
- Google Gemini API is blocked in China — avoid as default
- All search providers (Exa, Perplexity, Tavily) are accessible from China

## Agent Events (Streaming)

Events emitted during agent execution (used by CLI TUI and SSE server):

```typescript
type AgentEvent =
  | ThinkingEvent | AnswerTokenEvent | AnswerRollbackEvent
  | ToolStartEvent | ToolProgressEvent | ToolEndEvent | ToolErrorEvent
  | ToolApprovalEvent | ToolDeniedEvent | ToolLimitEvent
  | ContextClearedEvent | MemoryRecalledEvent | MemoryFlushEvent
  | DoneEvent;
```

## Adding New Skills

1. Create `src/skills/my-skill/SKILL.md` (or `agents/my-skill/SKILL.md` for project-level)
2. Add YAML frontmatter: `name`, `description`, `triggers[]`, optionally `subagent: true`, `tools[]`, `outputKey`
3. Write instructions in markdown body
4. Skills are auto-discovered at startup — no registration needed

## Adding New Tools

1. Create tool file in `src/tools/` using LangChain `StructuredToolInterface` + Zod schema
2. Register in `src/tools/registry.ts` via `getToolRegistry()`
3. Tool is auto-injected into system prompt description

## File Sandbox

`write_file` and `edit_file` are sandboxed to `.finclaw/` directory. Writing outside this directory requires user approval in the CLI approval flow.
