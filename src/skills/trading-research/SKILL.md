---
name: trading-research
description: >
  Produces a trade-decision research report for a stock. Runs 4 parallel analyst
  agents (market, fundamentals, sentiment, news-macro), an adversarial Bull/Bear
  debate, and a Risk debate (Aggressive/Conservative/Neutral) culminating in a
  PM sizing decision. Triggers when the user asks anything about a specific
  stock — buy/sell/hold, entry points, position sizing, price direction, or
  investment outlook. Also accepts mode=brief invocation from the research-desk
  orchestrator, which skips risk debate + reflection and ends with emit_verdict
  for batch-friendly structured output.
triggers:
  - "will it go up"
  - "will it go down"
  - "should i buy"
  - "should i sell"
  - "buy or sell"
  - "hold or sell"
  - "worth buying"
  - "investment case"
  - "investment outlook"
  - "entry point"
  - "position sizing"
  - "price target"
  - "还能涨吗"
  - "还会跌吗"
  - "能涨多少"
  - "应该买"
  - "该不该买"
  - "要不要买"
  - "能买吗"
  - "该买吗"
  - "可以买吗"
  - "要买吗"
  - "该卖吗"
  - "值得买"
  - "是否值得买"
  - "值得投资"
  - "能投资吗"
  - "该投资吗"
  - "应该投资"
  - "投资建议"
  - "买入建议"
  - "买入时机"
  - "是否适合买入"
  - "投资前景"
  - "仓位"
  - "目标价"
---

# Trading Research Skill

## Two modes — pick one based on caller args

The skill runs in one of two modes:

| Mode | When | Phase 5 (Risk Debate) | Phase 6 (Output) | Phase 7 (Reflect) |
|---|---|---|---|---|
| **`trade`** | Default — organic user query asking about a stock | ✓ runs | Trade-decision markdown report | ✓ runs |
| **`brief`** | Caller passes `mode=brief` in args (only `research-desk` orchestrator does this) | — skipped | `emit_verdict` tool call (structured JSON) | — skipped |

**How to detect mode:** read the caller args string. If it contains `mode=brief`, use brief mode. Otherwise, default to trade mode. The skill no longer supports separate "directional" or "thesis" modes — every organic user question gets the full trade-decision pipeline.

## Mandatory execution order

1. Phase 1 → classify + identify peers → done before any tool calls
2. Phase 2 → spawn 4 analyst agents in parallel → wait for all four reports
3. Phase 3 → call `debate_phase(...)` → wait for full debate output
4. Phase 4 → Research Verdict
5. Phase 5 → only in `trade` mode: call `risk_debate_phase(...)` → wait for PM decision
6. Phase 6 → final output (mode-dependent: markdown for trade, `emit_verdict` for brief)
7. Phase 7 → only in `trade` mode: call `reflect_and_learn(...)` + `memory_update`

Writing the debate or risk-debate yourself instead of calling `debate_phase` / `risk_debate_phase` is **not allowed**.

## Progress checklist

```
Trading Research Progress (mode={trade|brief}):
- [ ] Phase 1: Classify stock + peer identification
- [ ] Phase 2: 4 analyst agents in one turn (market, fundamentals, sentiment, news-macro)
- [ ] Phase 3: debate_phase(...) — 1-round (brief) or 2-round (trade) Bull/Bear
- [ ] Phase 4: Research Verdict
- [ ] Phase 5: risk_debate_phase(...) — TRADE MODE ONLY
- [ ] Phase 6: Output — Trade markdown report OR emit_verdict tool call
- [ ] Phase 7: reflect_and_learn(...) + memory_update — TRADE MODE ONLY
```

---

## Phase 1: Classify Stock + Detect Intent

### 1.A — Stock Classification

Determine which category the stock falls into — this controls data paths and risk checklists:

| Category | Examples | Key traits |
|---|---|---|
| **US stock** | AAPL, NVDA, MSFT, TSLA | USD-denominated, US exchange, SEC filings |
| **CN ADR** | BIDU, BABA, JD, PDD, NIO | US-listed, PRC operating company, VIE structure |
| **HK-listed CN stock** | 9888.HK, 0700.HK, 3690.HK | HK exchange, HKD, dual-listed possible |
| **A-share** | sh600519, sz000001, sh600036 | Shanghai/Shenzhen, CNY, domestic investors |

**CN ADR detection:** If the ticker is US-format but the company is a Chinese operating business, treat as CN ADR. It carries both US-market risks and China-specific risks. The Phase 6 conservative debater must address all 5 CN ADR mandatory risks.

**Dual-listed stocks:** Note both tickers (e.g. BIDU + 9888.HK for Baidu). Check if a significant ADR premium or discount exists — this is itself a signal worth noting.

### 1.B — Mode Resolution

Read the caller args string passed to this skill:

- If it contains `mode=brief`, set `mode = brief`. The args will also contain ticker / company / sector / signals / timing / sc_conviction passed by `research-desk`.
- Otherwise, set `mode = trade`. This is the default for any organic user query — whether the user phrased it as "should I buy?", "will it go up?", or "is it a good investment?", they get a full trade-decision analysis.

### 1.C — Peer Identification

Before calling `analyst_phase`, identify 2 most comparable companies for benchmark comparison.
These are passed as `peers` to the fundamentals analyst for live data comparison.

Common peer pairs by sector (use your knowledge — you don't need to search for this):

| Sector | Subject type | Suggested peers |
|---|---|---|
| CN coal chemicals / energy | A-share | 中煤能源 (601898.SS), 华鲁恒升 (600426.SS) |
| CN internet | ADR/HK | BABA (Alibaba), 0700.HK (Tencent) |
| CN EV | ADR/HK | NIO, XPEV, or 0175.HK |
| US semiconductor | US | AMD, INTC, QCOM (pick 2 most comparable) |
| US cloud/SaaS | US | Choose 2 from sector leaders |
| HK property | HK | 0016.HK (SHK Properties), 0012.HK (Henderson) |

Format peers as comma-separated tickers: `601898.SS,600426.SS`

### 1.D — Memory Check

Call `memory_search` with the ticker symbol and company name. If past analysis exists:
- Note the prior verdict and date
- Note any conditions that were flagged as change triggers
- Surface any significant changes in the final output

---

## Phase 2: Parallel Analyst Phase

Call the `analyst_phase` tool — a single call that spawns all four analyst sub-agents (market, fundamentals, sentiment, news-macro) concurrently and returns their combined reports:

```
analyst_phase(
  ticker = [tickers from Phase 1],
  company = [company from Phase 1],
  stock_type = [US | CN ADR | HK | A-share — from Phase 1],
  peers = [peer1,peer2 from Phase 1.C],
  depth = "standard"   // use "deep" for CN ADR stocks or stocks with significant recent events
)
```

**Wait for `analyst_phase` to return before proceeding to Phase 3.** The tool's output is the four combined analyst reports — pass it as `analystReports` to `debate_phase` in Phase 3.

Why a single tool call (`analyst_phase`) and not 4 parallel Agent calls? `analyst_phase` is callable from any execution context (main agent or sub-agent), uses `Promise.all` internally for true concurrency, and produces a deterministic combined output format. The Agent tool is intentionally not available to sub-agents (no nested spawning), so brief-mode invocation must use `analyst_phase`.

---

## Phase 3: Bull vs Bear Debate

Call `debate_phase` with the following parameters:
- `ticker`: [from Phase 1]
- `company`: [from Phase 1]
- `analystReports`: [full output from Phase 2]
- `maxRounds`: 2 in trade mode (use 3 for CN ADR or high-uncertainty situations); 1 in brief mode
- `mode`:
  - if our mode = `trade` → pass `"trade"`
  - if our mode = `brief` → pass `"investment"` (brief produces investment-thesis-style output without execution)

**Wait for the full debate output before proceeding to Phase 4.**

Do NOT write the debate yourself. The `debate_phase` tool runs each debater as an isolated
sub-agent with its own context, injects past lessons from financial memory, and enforces
round count via hard routing. Writing the debate manually bypasses all of this.

After the tool returns, read the debate output and note:
- Which side made the stronger overall case
- The single most contested claim (where bull and bear most directly disagreed)
- Any signal from the analyst reports that neither side engaged with adequately

---

## Phase 4: Research Verdict

Step out of both debate roles. Synthesize as Research Manager.

Assess:
- Which side of the debate was more convincing overall, and why
- The single most important factor driving the investment decision
- The one thing that would most change this assessment

State a preliminary stance: **Bullish / Cautiously bullish / Neutral / Cautiously bearish / Bearish**

Then route based on mode:
- **`trade`** → proceed to Phase 5
- **`brief`** → skip Phase 5; proceed directly to Phase 6 (emit_verdict)

---

## Phase 5: Risk Debate *(trade mode only — skip in brief mode)*

Call `risk_debate_phase` with the following parameters:
- `ticker`: [from Phase 1]
- `company`: [from Phase 1]
- `stockType`: [US | CN ADR | HK | A-share — from Phase 1]
- `researchVerdict`: [full Phase 4 Research Verdict text]
- `analystReports`: [Phase 2 analyst_phase output]
- `maxRounds`: 1 (use 2 for CN ADR stocks or high-uncertainty situations)

**Wait for the full risk debate output (including PM Decision) before proceeding to Phase 6.**

Do NOT write the risk debate yourself. The `risk_debate_phase` tool:
- Rotates Aggressive → Conservative → Neutral for each round
- Each debater is an isolated sub-agent with its own context and past lesson injection
- Conservative view automatically enforces the 5-risk CN ADR table for CN ADR stocks
- PM synthesis is an isolated sub-agent with final decision authority

After the tool returns, read the PM Decision section — this is the authoritative sizing decision.
Use it as the basis for the Phase 6 Trade decision mode output.

---

## Phase 6: Final Output

Output format depends on mode:
- **`trade`** → Trade-decision markdown report (below)
- **`brief`** → `emit_verdict` tool call (skip the markdown — see "Brief mode output" below)

### Language *(trade mode)*
Write the entire output in the **same language the user used**. If the query was in Chinese, write in Chinese. If in English, write in English.

---

### Trade mode output

```
## [Company Name] ([Ticker]) — Trade Decision

**Rating:** Buy / Overweight / Hold / Underweight / Sell
**Entry zone:** [price range or trigger condition, e.g. "on pullback to X–Y range" or "after earnings confirmation"]
**Position size:** Full / Half / Starter / None
**Stop-loss:** [price level or condition, e.g. "close below X" or "if Q2 revenue misses by >10%"]
**Target:** [price level or time-based exit, e.g. "X in 12 months" or "re-rate to sector P/E of Y"]
**Time horizon:** Tactical (1–3 months) / Fundamental (12–24 months)

---

### Add to position if
[Specific confirmation signal — early evidence the bull case is materializing]

### Exit if
[Specific invalidation signal — early evidence the bear case is materializing]

---

### Decision rationale
[2–3 paragraphs: synthesize the debate, explain what tipped the decision, why this entry/sizing/stop makes sense given the risk debate. Lead with the single most important factor. End with: "This decision changes if [specific condition]."]

---
*This is financial analysis, not personalized investment advice. Past performance does not predict future results. Consult a qualified financial advisor before making investment decisions.*
```

---

### Brief mode output

In brief mode, do NOT write a markdown report. Call `emit_verdict` as the **final tool call** — the tool persists the structured verdict to `.finclaw/scratchpad/verdicts/{ticker}-{date}.json` for the orchestrator to read.

Map the Phase 4 stance to the verdict and view fields:

| Phase 4 stance | `verdict` | `view` |
|---|---|---|
| Bullish | `Bullish` | `Looks interesting` |
| Cautiously bullish | `Cautiously bullish` | `Looks interesting` |
| Neutral | `Neutral` | `Fair value` |
| Cautiously bearish | `Cautiously bearish` | `Stretched` |
| Bearish | `Bearish` | `Avoid` |

Set `conviction`:
- `High` — one debate side clearly dominant; analyst signals coherent across all four dimensions
- `Medium` — meaningful uncertainty; one or more analysts diverged
- `Low` — debate closely matched; one analyst domain had insufficient data

Set `entry_zone`:
- `"immediate"` — timing is good, no significant entry red flags
- `"on pullback to ¥X"` — RSI > 68 or PARTIALLY_PRICED timing; cite the level
- `"after catalyst confirmation"` — wait for next quarterly or named event
- `"skip"` — verdict is Neutral or worse

Set `stop_suggestion_pct`: `8` default; `5` if RSI > 68 or market-analyst flagged elevated volatility.

Extract from the analyst reports and pass through:
- `pe`, `pb`, `rsi`, `book_signal`, `flow_15d_yi` — pass `null` if not provided
- `peer_verdict` — one sentence from fundamentals-analyst (premium/discount vs peers)
- `policy_signal` — TAILWIND / NEUTRAL / HEADWIND from news-macro-analyst
- `sentiment_signal` — Bullish / Neutral / Bearish from sentiment-analyst
- `signals` — CNINFO signals from caller args
- `timing` — NOT_REFLECTED / EARLY_STAGE / PARTIALLY_PRICED from caller args
- `bull_key` — single strongest bull argument (one sentence with specific data)
- `bear_key` — single strongest bear counter-argument (one sentence with specific data)
- `change_if` — specific condition that would flip this verdict
- `past_analysis` — prior verdict + date if `memory_search` found one, else null

After `emit_verdict` returns, your response is complete. Do not write a markdown report. Do not run Phase 7.

---

## Phase 7: Reflect and Learn *(trade mode only — skip in brief mode)*

Skip this phase entirely if `mode === brief`. The research-desk batch hasn't yet produced an outcome to reflect on; reflection happens after the trade actually executes.

In trade mode, call `reflect_and_learn` after the Phase 6 markdown report is written:

```
reflect_and_learn(
  ticker       = [primary ticker from Phase 1],
  company      = [company name],
  verdict      = [final rating from Phase 6 — e.g. "Hold — cautiously bearish"],
  debateHistory = [full debate_phase output from Phase 3],
  riskHistory  = [full risk_debate_phase output from Phase 5],
  analystReports = [analyst_phase output from Phase 2],
)
```

Then call `memory_update` to record in MEMORY.md:
- Ticker, company name, date of analysis
- Final verdict/rating reached
- The single most important factor driving the decision
- The condition stated in "This view changes if"

**What reflect_and_learn does:**
- Extracts one lesson per role (bull, bear, PM) via focused LLM calls
- Stores them in `FinancialLessonsStore` (SQLite, persists across sessions)
- Future `debate_phase` and `risk_debate_phase` calls for similar situations automatically retrieve these lessons via BM25 and inject them into each debater's context

This is the compounding edge: every executed-trade analysis makes the next one better.

