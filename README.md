# FinClaw: Autonomous Financial Research Agent

FinClaw is an AI-driven autonomous agent for financial research and portfolio management. It decomposes financial questions into structured research plans, executes tools with real-time market data, runs Bull/Bear debates, and manages a live A-share portfolio with automatic stop-loss execution.

---

## Capabilities

- **A-Share Research**: Real-time quotes, L2 order book, fund flow, CNINFO filings — no API keys required
- **Portfolio Management**: Full daily trading cycle for ¥50,000 A-share retail accounts
- **Automated Scheduling**: Evening research → morning execution → EOD reflection, triggered automatically
- **Feishu Notifications**: Session summaries and stop-loss alerts sent to your phone
- **XtQuant Integration**: Automatic stop-loss execution via MiniQMT during market hours
- **Multi-Provider LLM**: DeepSeek (default, China-accessible), Anthropic, OpenAI, Google, Ollama
- **Multi-Channel**: CLI (TUI), Web API (SSE streaming), Next.js dashboard

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh) v1.0+
- At least one LLM API key (DeepSeek recommended for China)
- Python 3.9+ (for XtQuant bridge, Windows only)

### Installation

```bash
git clone https://github.com/zhangailing/FinClaw.git
cd FinClaw
bun install
cp env.example .env
# Edit .env — add LLM key at minimum (DEEPSEEK_API_KEY)
```

### Launch

| Mode | Command |
|---|---|
| Interactive CLI | `bun start` |
| HTTP API server | `bun run server` |
| Web dashboard | `cd frontend && npm run dev` |
| Full stack | `docker compose up` |

---

## Portfolio Management Agent

The portfolio management agent runs a three-phase daily cycle for A-share trading.

### Architecture

```
Windows machine (always on during trading days)
├── Terminal 1: bun run server          ← FinClaw HTTP API on :3001
└── Terminal 2: python xtquant_bridge/bridge.py --schedule
                  │
                  ├── Market hours: real-time stop-loss via XtQuant ticks
                  ├── 21:00 CST → triggers "evening research"
                  ├── 09:31 CST → triggers "morning check"
                  └── 15:05 CST → triggers "EOD session"
                              │
                        FinClaw runs the skill
                        skill calls send_feishu(...)
                              │
                        📱 Feishu message on your phone
```

### Daily Cycle

#### 21:00 — Evening Research (晚间研报)

Runs after market close when all data is final:
- Fetches EOD L2 order book (closing institutional flow signal)
- Retrieves CNINFO filings published today (年报/季报/增持/减持)
- Reviews current positions — applies hard exit rules
- Runs stock-selection pipeline for new candidates
- Builds a concrete T+1 trade plan, saves to `.finclaw/scratchpad/evening-plan.json`
- Sends Feishu summary: regime, exits, buys, stops

#### 09:31 — Morning Execution (早间操作)

Runs one minute after A-share market open:
- Reads last night's plan
- Fetches current open prices — checks for overnight gaps
- GO / NO-GO / ADJUST decision per planned order
- Checks if XtQuant bridge executed any automatic stops overnight
- Sends Feishu summary: confirmed orders, skipped orders, cash flow

#### 15:05 — EOD Reflection (收盘复盘)

Runs five minutes after market close:
- Fetches final closing prices and closing L2 book signal
- Runs `calc_portfolio_metrics` with `log_snapshot=true` — permanent daily record
- Calls `reflect_and_learn` to distill lessons into agent memory
- Prepares tonight's research agenda
- Sends Feishu summary: daily P&L, book signals, agenda

### Notifications (Feishu)

The agent sends session summaries and stop-loss alerts to your phone via Feishu. The tool silently skips if `FEISHU_WEBHOOK` is not set.

**Messages you receive:**

| Time | Content |
|---|---|
| 9 PM | 📋 Market regime, position verdicts, tonight's trade plan |
| 9:31 AM | 🔔 Order confirmation, price gaps, cash flow |
| 3:05 PM | 📊 Daily P&L, book signals, tomorrow's research agenda |

#### Feishu (飞书)

1. Open Feishu → create or use an existing group
2. Group Settings → Bots → Add Bot → Custom Bot
3. Enable **Signature Verification**
4. Copy webhook URL and secret to `.env`:

```
FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_TOKEN
FEISHU_SECRET=YOUR_SIGNING_SECRET
```

All three phases call `send_feishu` at the end to deliver the summary.

### XtQuant Bridge Setup (Windows + MiniQMT)

The bridge connects FinClaw to your MiniQMT broker terminal for automatic stop-loss execution during market hours.

```bash
cd xtquant_bridge
pip install flask

# Development (no real orders):
python bridge.py --mock --schedule

# Live trading:
python bridge.py \
  --account YOUR_ACCOUNT_ID \
  --broker-path "C:\国金证券QMT交易端\bin.x64" \
  --schedule \
  --finclaw-url http://127.0.0.1:3001
```

The bridge exposes a local HTTP API on port 7777:

| Endpoint | Description |
|---|---|
| `GET /status` | Bridge status, subscribed codes, today's auto-executions |
| `GET /prices` | Latest real-time prices from XtQuant |
| `POST /prices` | Push Sina prices for stop-loss checking (mock mode) |
| `GET /positions` | Broker positions (live) or portfolio.json (mock) |
| `POST /orders` | Place buy/sell orders via MiniQMT |
| `GET /scheduler/status` | Scheduler state, fired phases today |
| `POST /scheduler/fire` | Manually trigger a phase (testing) |

Manually trigger a phase without waiting for the clock:

```bash
curl -X POST http://localhost:7777/scheduler/fire \
  -H "Content-Type: application/json" \
  -d '{"label": "晚间研报"}'
```

### Account Constraints

The agent enforces all A-share retail account rules automatically:

| Rule | Value |
|---|---|
| Starting capital | ¥50,000 CNY |
| Maximum positions | 6 |
| Cash reserve | ≥ 10% (≥ ¥5,000) |
| Max single position | 35% of total capital |
| Sector limit | ≤ 2 stocks per sector |
| Lot size | 100 shares minimum |
| T+1 | Shares bought today cannot be sold until tomorrow |
| Stop loss | Required for every position before buy is logged |
| Default stop | 8% below average cost |

### Portfolio Tools

| Tool | Description |
|---|---|
| `get_portfolio` | Read positions, cash, trade history |
| `update_portfolio` | Add/update/close positions, log trades |
| `calc_portfolio_metrics` | Live P&L, drawdown, weights, high-watermark |
| `check_stop_loss` | Classify positions: triggered / near_stop / safe / target_hit |
| `calc_trade_cost` | Commission + stamp duty + transfer fee, lot validation |
| `calc_position_size` | Size a position within account risk limits |
| `check_t1` | Verify T+1 eligibility before any sell decision |
| `xtquant_live` | Call XtQuant bridge: prices, positions, place orders |
| `send_feishu` | Send post/text/alert to Feishu group bot |

---

## A-Share Data Sources (No Auth Required)

| Source | Tool | Data |
|---|---|---|
| Sina Finance | `get_sina_stock_info` | Price, OHLCV, L2 order book, news, financials |
| Sina Screener | `sina_screener` | Bulk A-share screen by P/E, P/B, turnover, change |
| Baidu Finance | `baidu_stock_flow` | Fund flow 15d/15w, margin balance MoM |
| CNINFO | `get_cninfo_announcements` | Official filings: 增持/减持/年报/重大事项 |
| CCTV 新闻联播 | `cctv_news` | Policy intelligence from state broadcaster |
| Gov.cn | `get_gov_policy` | State Council and NDRC policy releases |
| Macro calendar | `macro_calendar` | Economic data release schedule |

### L2 Order Book Signal (`book.signal`)

The Sina `priceinfo` endpoint returns EOD institutional flow derived from the closing order book:

| Signal | Meaning |
|---|---|
| `STRONG_ACCUMULATION` | `imbalance_ratio > 2.5` — institutional buying at close |
| `BUY_PRESSURE` | `imbalance_ratio 1.5–2.5` — moderate buy-side demand |
| `BALANCED` | Near equal bid/ask |
| `SELL_PRESSURE` | `imbalance_ratio 0.4–0.67` — sell-side dominance |
| `STRONG_DISTRIBUTION` | `imbalance_ratio < 0.4` — institutional exit signal |

`STRONG_DISTRIBUTION` at close is a hard exit trigger in the portfolio-review skill.

---

## Skills

Skills are markdown files with YAML frontmatter that instruct the agent on how to run a workflow. They are auto-discovered at startup.

| Skill | Trigger phrases | Description |
|---|---|---|
| `manage-portfolio` | "manage my portfolio", "今天怎么操作" | Full session: regime → review → discovery → construction |
| `portfolio-evening` | "evening research", "晚上研究" | 9 PM research phase |
| `portfolio-morning` | "morning check", "早上操作" | 9:31 AM execution phase |
| `portfolio-eod` | "EOD session", "收盘复盘" | 3:05 PM reflection phase |
| `portfolio-review` | "review my portfolio", "查看我的持仓" | Review all positions for EXIT/HOLD |
| `portfolio-construct` | (called internally) | Build trade plan, size positions |
| `stock-selection` | "选股", "scan the market" | 5-phase A-share selection pipeline |
| `trading-research` | "research 600519" | Deep single-stock Bull/Bear debate |

### Adding a Skill

```bash
mkdir src/skills/my-skill
cat > src/skills/my-skill/SKILL.md << 'EOF'
---
name: my-skill
description: What this skill does
triggers:
  - "trigger phrase"
subagent: false
---

Skill instructions here...
EOF
```

Skills are loaded automatically — no registration needed.

---

## Configuration

### `.env`

```bash
# LLM (at least one required — DeepSeek works from mainland China)
DEEPSEEK_API_KEY=...
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...

# Notifications
FEISHU_WEBHOOK=https://open.feishu.cn/open-apis/bot/v2/hook/...
FEISHU_SECRET=...

# XtQuant bridge (Windows only, required for live order execution)
XTQUANT_ACCOUNT=your-broker-account-id
MINIQMT_PATH=C:\国金证券QMT交易端\bin.x64
XTQUANT_BRIDGE_URL=http://127.0.0.1:7777

# Search (optional — Chinese web search works without keys)
EXASEARCH_API_KEY=...
```

### `SOUL.md`

Agent identity and investment philosophy, injected into every system prompt. Edit to reflect your personal trading style.

### `.finclaw/portfolio.json`

Runtime portfolio state. Initialized with ¥50,000 and default risk limits. Edit `total_capital` and `cash` to match your actual account balance before first use.

---

## Project Structure

```
src/
  agent/          # Core agent loop, event streaming, context management
  skills/         # Domain workflow SKILL.md files
  tools/          # Executable tools (finance, portfolio, notify, search, etc.)
  memory/         # SQLite FTS5 + vector embeddings, lessons store
  agents/         # Sub-agent definitions (.md files)

xtquant_bridge/
  bridge.py       # Python bridge: XtQuant market watch + scheduler + HTTP API

.finclaw/
  portfolio.json  # Positions, cash, trade history, daily snapshots
  scratchpad/     # Evening plan, agent working files
  memory/         # Indexed memory files
```

---

## China Deployment Notes

- Default provider DeepSeek is accessible from mainland China
- Docker image uses npmmirror (Taobao) registry and system Chromium
- Google Gemini API is blocked in China — do not use as default
- All search providers (Exa, Perplexity, Tavily) are accessible from China
- XtQuant bridge requires Windows — run FinClaw server on the same Windows machine

---

## License

MIT License
