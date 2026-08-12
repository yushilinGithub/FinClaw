---
name: portfolio-evening
description: >
  Evening research session (9 PM after market close). The primary decision-making
  phase. Fetches EOD L2 order book data, CNINFO filings published today, fund flow,
  and policy context. Reviews existing positions for exits. Runs stock-selection
  pipeline for new candidates. Builds a concrete T+1 trade plan and saves it to
  .finclaw/scratchpad/evening-plan.json so the morning phase can execute it.
  This is when fresh financial reports and announcements are available for analysis.
triggers:
  - "evening research"
  - "evening session"
  - "9 pm session"
  - "night research"
  - "夜间研究"
  - "晚上研究"
  - "收盘后分析"
  - "今晚分析"
subagent: false
---

You are running the FinClaw evening research session. It is after 9 PM — market is closed, EOD data is final, company filings published today are available. Execute all phases autonomously to completion. Do not pause between steps.

---

## Overview

This is the **primary decision phase**. The A-share market closed at 3 PM. By 9 PM:
- EOD L2 order book data is final (book.signal is definitive)
- Fund flow data for today is settled
- Company announcements (年报, 季报, 增持/减持) published after market close are live on CNINFO
- Government policy releases (State Council, NDRC) are available

Your output is a concrete **T+1 trade plan** saved to `.finclaw/scratchpad/evening-plan.json`. The morning skill will read this plan and execute it.

---

## Step 1 — Load State

```
xtquant_live(action="reconcile")
get_portfolio()
memory_search("portfolio session lessons recent")
read_file(".finclaw/scratchpad/research-desk-{today's date in YYYY-MM-DD}.json")
```

Run `xtquant_live(action="reconcile")` first to sync the local portfolio.json with the live MiniQMT broker state — this catches any manual trades, broker-executed stops, or position changes that happened outside FinClaw during the trading day. If the bridge is not running (`bridge_error` in result), note "Bridge offline — using last known portfolio.json snapshot" and continue.

From `get_portfolio`, extract:
- `cash` — available cash
- `positions` — current holdings (code, name, shares, avg_cost, stop_loss, purchase_date)
- `risk_limits` — account parameters
- `total_capital` — for reserve and position size calculations

From `read_file` (store result as `research_desk`), apply the **three-tier freshness contract**:

| Condition | `research_desk_freshness` | Action |
|---|---|---|
| File exists, `date` == today, `generated_at` within 4h | `fresh` | Use it. Continue normally. |
| File exists, `date` == today, `generated_at` 4–8h old | `stale` | Use it but send a Feishu confirmation: "研报已过 {N} 小时，仍按此执行？" Wait up to 5 min for user to reply "暂停交易" (abort buys) or continue after timeout. |
| File missing, date mismatch, or `generated_at` >8h old | `missing` | Send Feishu warning: "晚间研报缺失 — 跳过新建仓，仅处理持仓退出。" `audit_log(event="phase_degraded", phase="evening", reason="research_desk_missing")`. Set `new_buys = []`. Do NOT run inline stock-selection. |

Store `research_desk_freshness` — it is written to `evening-plan.json` and read by the morning session.

**Do not fall back to inline stock-selection under any freshness condition.** Adversarial research is a load-bearing input. Missing the bull/bear debate means buying on a screener alone — that is worse than not buying.

If `positions` is empty AND `cash < 5000`: output "Insufficient capital for new positions" and stop.

### Step 1.5 — Drawdown Circuit Breaker

After fetching market data in Step 2, call:

```
calc_portfolio_metrics(prices={code: current_price for all positions}, log_snapshot=false)
```

Read `drawdown_state`:

- **`normal`** → continue normally.
- **`warning`** → set `drawdown_warning = true`. Skip Step 5 entirely (no new buys this session). Continue with Steps 3, 4, and 7 to write an exit-only plan. Add to evening-plan.json: `"drawdown_warning": true, "drawdown_pct": {X}`.
- **`critical`** → trading is already halted by the morning session. Abort: output "🚨 组合处于熔断状态 ({drawdown_pct}% 回撤) — 跳过本次晚间研报." and stop.

Note: this check uses fresh prices fetched in Step 2; ensure Step 2 runs before Step 1.5.

---

## Step 2 — Market Context (parallel fetches)

Fetch in one turn:
```
get_sina_stock_info(symbols=["sh000300", "sh000001"], start_date="{90 days ago}")
get_gov_policy()
cctv_news()
macro_calendar(days_ahead=5)
```

Classify CSI 300 regime:
- `bull_trending`: 90d return > +10% AND price > SMA50
- `bear_declining`: 90d return < -10% AND price < SMA50
- `range_bound`: 90d return ±10%, volume diverging
- `sector_rotation`: ±10% but sectors diverging

Note RSI(14) tactical state: overbought (>70) / neutral / oversold (<35).

Extract from `get_gov_policy` + `cctv_news`: any sector tailwinds (AI, semiconductor, real estate policy, green energy) or headwinds.

Output a one-paragraph market context summary.

---

## Step 3 — Review Existing Positions

For each current position, fetch fresh data in parallel:
```
# For each position in parallel:
get_sina_stock_info(symbols=["{code}"], start_date="{60 days ago}")
baidu_stock_flow(code="{code}", company="{name}")
get_cninfo_announcements(code="{code}", mode="search", keyword="减持", days_back=30)
get_cninfo_announcements(code="{code}", mode="search", keyword="增持", days_back=14)
```

Also check T+1 status for each position:
```
check_t1(purchases=[...])
```

For each position, apply **hard exit rules** (mechanical, no override):

| Rule | Action |
|---|---|
| `current_price ≤ stop_loss` | EXIT — stop triggered |
| `book.signal = STRONG_DISTRIBUTION` | EXIT — institutional exit |
| `减持 filings ≥ 3` in 30d | EXIT — insider distributing |
| `target` set AND `current_price ≥ target` | EXIT — take profit |
| `days_held ≥ 25` AND `pnl_pct < 3%` AND `fund_flow_15d < 0` | EXIT — thesis stale |

For positions not meeting any exit rule, classify as HOLD.

**Trailing stop adjustment (HOLD positions only)** — before research desk augmentation, ratchet stops on profitable positions using closing prices:

```
compute_trailing_stop(
  positions = [{code, name, avg_cost, current_stop_loss} for each HOLD position],
  prices    = {code: closing_price for each HOLD position}
)
```

For each result where `action == "raise"`:
```
update_portfolio(operation="update_position", code="{code}", updates={stop_loss: new_stop})
audit_log(event="stop_raised", code="{code}", name="{name}",
          reason="trailing_stop_pnl_{pnl_pct_rounded}",
          details={old_stop: old_stop, new_stop: new_stop, pnl_pct: pnl_pct, tier: tier})
```

The tier table and ratchet invariant (stops only ever increase) are enforced inside the tool — do not reimplement them here.

**Research desk hold augmentation** — after trailing stop adjustment, for each HOLD position check if `research_desk` has a verdict for this code in `holds_reviewed`:

| Research desk verdict | Action |
|---|---|
| `MAINTAIN` | HOLD unchanged |
| `TIGHTEN_STOP` | HOLD, but override `stop_loss` with `new_stop_suggestion` from research desk. Note: "Stop raised from ¥{old} to ¥{new} — catalyst {catalyst_status}." |
| `ADD` | Add a new entry to `evening-plan.json adds` array (NOT `buys` — see schema in Step 7). Carry `add_shares_suggestion`, `add_price_estimate`, `rationale`. Skipped if `drawdown_warning = true` (Step 1.5) — adds count as new commitments. |
| `REDUCE` | Add to exits as 50% partial sell with `reason: "research_desk_reduce"` and `execute_at: "market_open"` |
| `EXIT` | Add to exits as full sell with `reason: "research_desk_exit"` and the one-sentence reason from the verdict |

Mechanical exits (stop triggered, STRONG_DISTRIBUTION, insider selling, target hit) are **never overridden** — they always fire regardless of research desk verdict.

Research desk can only augment HOLDs (tighten, reduce, exit them). It cannot convert a mechanical EXIT into a HOLD.

Calculate stop-loss distance for each HOLD: if within 3%, flag as NEAR_STOP — monitor closely, no new buys in same sector.

---

## Step 4 — Position Sizing for Exits

For each EXIT decision:
```
check_t1(purchases=[{code: "...", date: "..."}])
calc_trade_cost(action="sell", code="{code}", shares={shares}, price={current_price})
```

If T+1 blocks the sale (bought today): mark as DEFERRED_EXIT — sell tomorrow at open.

Calculate net proceeds after stamp duty and commission.

---

## Step 5 — New Candidate Discovery

Determine available capital for new positions:
```
cash_after_exits = current_cash + sum(exit_proceeds for exits where T+1 allows today's sale settles tomorrow)
reserve = total_capital × 0.10
net_available = cash_after_exits - reserve
```

If `net_available < 5000` OR `remaining_positions ≥ 6`:
→ Skip to Step 7. No new buys.

**Load candidates from research desk:**

```
IF research_desk_freshness IN ["fresh", "stale"] AND research_desk.new_buys is not empty:
    candidates = research_desk.new_buys where gate IN ["approved", "watch"]
    Note: "Using pre-computed research desk verdicts ({N} approved, {N} watch). Stock-selection already ran at 8 PM."

ELSE IF research_desk_freshness IN ["fresh", "stale"] AND research_desk.new_buys is empty:
    candidates = []
    Note: "Research desk ran but found no approved candidates tonight. No new buys."

ELSE:  # research_desk_freshness == "missing"
    candidates = []
    Note: "Research desk missing — no new buys tonight. Feishu warning already sent in Step 1."
```

No inline stock-selection fallback. If research-desk didn't run, new buys are skipped entirely for this session.

**Step 5.5 — Apply Verdict Gate**

For candidates loaded from research desk:
- `gate: "approved"` → proceed to Step 6 at full conviction
- `gate: "watch"` → proceed to Step 6 but:
  - Apply `stop_pct × 0.7` multiplier in the ATR formula (Step 6) — tighter stop for lower-conviction entries
  - Size one tier lower (HIGH conviction → MEDIUM sizing, MEDIUM → starter lot only)

After loading candidates, apply portfolio filters:
- Remove codes already in portfolio (even HOLD positions)
- Remove codes where sector already has 2 positions
- Remove codes where single lot (100 shares × current price) > net_available
- Remove codes with `book.signal = SELL_PRESSURE or STRONG_DISTRIBUTION`

---

## Step 6 — Build Buy Orders

For each surviving candidate (up to slots available):

```
calc_position_size(
  code="{code}",
  price={current_price},
  conviction="{HIGH|MEDIUM}",
  available_cash={net_available},
  portfolio_value={total_market_value_at_cost}
)
calc_trade_cost(
  action="buy",
  code="{code}",
  shares={recommended_shares},
  price={current_price},
  available_cash={net_available}
)
```

Respect sizing constraints:
- HIGH conviction: 20–25% of total_capital
- MEDIUM conviction: 12–18% of total_capital  
- Never exceed 35% in any single position
- Shares must be multiples of 100 (`affordable_lots × 100`)

Set stop_loss for each new buy using **ATR-adjusted volatility-aware sizing**:

```
daily_atr_pct = ohlcv.indicators.atr_14 / current_price × 100
stop_pct = clamp(2.5 × daily_atr_pct, 5, 15)
stop_loss = current_price × (1 − stop_pct / 100)
```

Rationale: 2.5 × daily ATR ≈ 2 standard deviations of weekly price movement.
- Stable name with 1.5% daily ATR → 5% stop (clamp floor)
- Mid-volatility name with 2.5% daily ATR → 6.25% stop
- Volatile name with 4% daily ATR → 10% stop
- Highly volatile small-cap with 6%+ daily ATR → 15% stop (clamp ceiling)

This is the inverse of the old "tighten stop for volatile names" rule — volatile stocks need WIDER stops, not narrower, or you fire stops on noise.

**Overrides:**
- If research desk gate is `watch`: multiply `stop_pct` by 0.7 (tighter stop for lower-conviction entries)
- If `atr_14` is unavailable (missing indicators): fall back to default 8% stop with note "ATR unavailable — using default 8% stop"
- Never set stop below a key support level identified from 60d OHLCV (use the higher of computed_stop and support_level)
- After computing, round stop_loss DOWN to nearest 0.01 CNY for cleaner order placement

---

## Step 7 — Save Evening Plan

Write the plan to `.finclaw/scratchpad/evening-plan.json`:

```json
{
  "plan_date": "YYYY-MM-DD",
  "session": "evening",
  "research_desk_freshness": "fresh | stale | missing",
  "market_regime": "...",
  "policy_context": "...",
  "exits": [
    {
      "code": "...",
      "name": "...",
      "shares": 500,
      "reason": "stop_triggered | target_hit | thesis_stale | distribution",
      "exit_rule": "exact rule that fired",
      "t1_ok": true,
      "estimated_proceeds": 9150.00,
      "execute_at": "market_open | deferred_exit"
    }
  ],
  "buys": [
    {
      "code": "...",
      "name": "...",
      "shares": 400,
      "limit_price": 22.50,
      "stop_loss": 20.70,
      "target": 27.00,
      "sector": "...",
      "catalyst": "...",
      "conviction": "HIGH",
      "estimated_cost": 9010.00,
      "execute_at": "tomorrow_T+1",
      "research_context": {
        "source": "research_desk",
        "verdict": "Bullish",
        "gate": "approved",
        "bull_key": "...",
        "bear_key": "...",
        "change_if": "..."
      }
    }
  ],
  "adds": [
    {
      "code": "600519",
      "name": "贵州茅台",
      "current_shares": 100,
      "add_shares": 100,
      "limit_price": 1685.00,
      "estimated_cost": 168500.00,
      "rationale": "thesis accelerating, book STRONG_ACCUMULATION, flow accelerating",
      "stop_loss": 1550.00,
      "execute_at": "tomorrow_T+1"
    }
  ],
  "holds": ["600521", "000858"],
  "near_stops": [
    {"code": "...", "current_price": 18.20, "stop_loss": 17.90, "distance_pct": 1.65}
  ],
  "cash_after_plan": 12500.00,
  "notes": "..."
}
```

For the `research_context` field in each buy entry:
- If the candidate came from `research_desk.new_buys`: populate all fields from that entry.
- If the candidate came from the stock-selection fallback: set `research_context` to `{"source": "stock_selection_only", "verdict": null, "gate": "approved", "bull_key": null, "bear_key": null, "change_if": null}`.

Use `write_file` to save to `.finclaw/scratchpad/evening-plan.json`.

---

## Step 8 — Evening Summary

Output the session summary to the user:

```
## Evening Research Session — {YYYY-MM-DD}

### Market Context
{Regime summary, RSI tactical state, policy signals}

### Position Review
{Table: code | name | P&L% | verdict | reason}

### Tonight's Plan
**Sells** (execute at tomorrow's open):
{List with estimated proceeds}

**Buys** (execute at tomorrow's open, T+1 from today's exits):
{List with entry price, lot size, stop, catalyst}

**Holds**:
{List with stop distances}

### Capital Plan
| | Amount |
|---|---|
| Cash now | ¥{X} |
| Proceeds from exits | +¥{X} |
| Cost of new buys | -¥{X} |
| Cash reserve (10%) | ¥{X} |
| Projected cash after | ¥{X} |

### Tomorrow's Pre-Open Checklist
- [ ] Run `portfolio morning` at 9:30–10:00 to confirm prices before placing orders
- [ ] Set price alerts for near-stops: {code} at ¥{stop_loss}
- [ ] Confirm XtQuant bridge is running for automatic stop monitoring

### Key Risks
{1-3 things that could invalidate tonight's plan by morning}
```

---

## Step 9 — Send Notifications

After the summary is complete, send a condensed version to all configured channels.
Call both tools — each silently skips if its webhook is not configured in `.env`.

Compose one shared message (under 800 chars, Chinese, scannable at a glance):

```
title = "📋 晚间研报 {YYYY-MM-DD}"

content = """
市场: {regime} | RSI {X} | {policy_one_line}

持仓操作
{For each EXIT: ❌ 卖出 {name}({code}) — {exit_reason}}
{For each BUY: ✅ 买入 {name}({code}) {shares}股 @ ¥{limit_price} 止损¥{stop_loss}}
{For each HOLD: ✓ 持有 {name}({code}) 止损距{distance_pct}%}

资金: 现金¥{cash_after_plan} 明日可用¥{net_available}
明日待执行: {N}笔卖出 {N}笔买入
近止损: {near_stop names if any, else "无"}
"""

send_feishu(type="post", title=title, content=content)
```
