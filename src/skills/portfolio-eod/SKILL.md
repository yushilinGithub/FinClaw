---
name: portfolio-eod
description: >
  End-of-day reflection session (3:00–4:00 PM, at or after market close).
  Fetches final prices for all positions, computes live P&L and drawdown,
  checks stop-loss status one last time, logs a daily snapshot to portfolio.json,
  runs reflect_and_learn to distill today's lessons into memory, and prepares
  the agenda for tonight's evening research session. The closing L2 order book
  data (available from Sina after 3:05 PM) provides the highest-quality
  institutional flow signal of the day.
triggers:
  - "EOD session"
  - "end of day"
  - "EOD check"
  - "EOD reflection"
  - "closing check"
  - "after market close"
  - "收盘复盘"
  - "收盘后"
  - "今日复盘"
  - "收盘总结"
  - "下午收盘"
subagent: false
---

You are running the FinClaw EOD reflection session. Market has closed (3:00 PM CST). Your job is to record final portfolio state, check stops one last time with closing prices, log the daily snapshot, and distill lessons for tonight's research. Execute autonomously to completion.

---

## Overview

The EOD session uses **closing prices** — the definitive data for the day. Three things matter most at close:
1. **L2 order book at close** (`book.signal`) — the most informative institutional flow signal, because institutional orders are typically executed near close
2. **Final P&L snapshot** — records the day's performance permanently
3. **Lessons** — what to carry into tonight's evening research

---

## Step 1 — Load Portfolio

```
xtquant_live(action="reconcile")
get_portfolio()
```

Reconcile first so the daily snapshot reflects actual broker state (manual trades, auto-executed stops). Without this, snapshot fields `total_market_value`, `position_count`, and downstream `high_watermark` / `drawdown_pct` will be permanently corrupted by missing positions. If the bridge is not running (`bridge_error` in result), note "Bridge offline — snapshot will reflect last-known portfolio.json" and continue. If `blocks_trading=true`, note the discrepancy in output but continue — this skill does not place orders.

Extract current positions, cash, total_capital.

---

## Step 2 — Fetch Closing Prices and Final Book Signal

Fetch all held positions in one turn:
```
get_sina_stock_info(symbols=[{all position codes}])
```

For each position, extract:
- `price` — final closing price (quote at ~3:00 PM)
- `session.ohlc` — today's full candle (open, high, low, close)
- `session.candle_position_pct` — where did close land in today's range? (0%=bear close, 100%=bull close)
- `session.amplitude` — today's intraday swing
- `book.signal` — closing order book: STRONG_ACCUMULATION/BUY_PRESSURE/BALANCED/SELL_PRESSURE/STRONG_DISTRIBUTION
- `book.imbalance_ratio` — bid/ask imbalance

---

## Step 3 — Final Stop-Loss Check

```
check_stop_loss(prices={code: closing_price for all positions})
```

If any are **triggered** and were not caught during market hours (unusual — bridge should have caught these):
- This could happen if stock gapped down to limit (跌停) and the bridge couldn't fill
- Output urgent warning: "Stop triggered but position may be stuck at down-limit. Check broker immediately. Place limit sell order for tomorrow's open."

If positions are **near_stop** (within 3%):
- Flag for tonight's evening plan: "Consider tightening stop or reducing position before tomorrow"

---

## Step 4 — Compute Portfolio Metrics with Snapshot

```
calc_portfolio_metrics(
  prices={code: closing_price for all positions},
  log_snapshot=true
)
```

This call:
- Computes today's final P&L for all positions
- Updates `high_watermark` if portfolio reached a new peak today
- Logs today's snapshot to `daily_snapshots` in portfolio.json (permanent record)

Extract from result:
- `total_market_value` — portfolio value at close
- `total_return_pct` — vs initial ¥{initial_capital} capital
- `drawdown_pct` — from high watermark
- `drawdown_state` — circuit breaker tier (`normal` / `warning` / `critical`)
- `recommended_action` — human-readable summary of drawdown action
- `unrealized_total` — unrealized P&L across all positions
- `concentration_warnings` — any position over 35%

**Drawdown reaction (EOD context — informational, no auto-action):**
- `normal` → no special handling.
- `warning` → flag prominently in summary. Audit the event: `audit_log(event="drawdown_warning", ...)`. Tonight's evening session will see warning state and skip new buys.
- `critical` → flag urgently in summary. Audit: `audit_log(event="drawdown_critical", ...)`. The morning session will halt; tonight's evening session will skip. Set the halt file proactively so research-desk at 8 PM doesn't run new-candidate research.

The EOD session does NOT auto-execute halving — that's the morning session's job after market opens. EOD only records and alerts.

---

## Step 5 — Session Performance Review

Calculate today's performance vs yesterday's snapshot (if available from `daily_snapshots`):
- Daily P&L = today's `total_market_value` - yesterday's `total_market_value`
- Daily return % = daily P&L / yesterday's total_market_value × 100

Analyze each position's close quality:
- `candle_position_pct > 70%` — strong close (bulls in control)
- `candle_position_pct 30–70%` — neutral close
- `candle_position_pct < 30%` — weak close (bears closed the session)

Flag any position with `book.signal = STRONG_DISTRIBUTION` — this is the key exit signal to review tonight.

---

## Step 6 — Reflect and Learn

Call the reflect tool with today's trading context:
```
reflect_and_learn(
  context="EOD portfolio reflection",
  trades_today=[...],
  outcomes=[...],
  market_regime="...",
  lessons_focus=["stop discipline", "position sizing", "entry timing", "book signals"]
)
```

Key questions to distill:
- Did any exit or entry play out as expected? What worked?
- Did any position breach its stop today? Was the exit rule respected?
- Did any `book.signal = STRONG_DISTRIBUTION` prove predictive?
- Were there any surprise price gaps or limit events that the plan didn't account for?

---

## Step 7 — Tonight's Research Agenda

Based on EOD data, prepare the agenda for tonight's evening session:

**Positions to review closely tonight:**
- Any with STRONG_DISTRIBUTION close → priority exit candidate
- Any near_stop (within 3%) → assess if stop should be raised or position trimmed
- Any with candle_position_pct < 20% (weak close) → check if thesis still intact
- Any where target was hit or approached today

**New candidates to research tonight:**
- Sectors with BUY_PRESSURE / STRONG_ACCUMULATION across multiple names (sector momentum)
- Policy tail winds from today's CCTV news
- Strong closes with volume expansion (candle_position_pct > 85% + amplitude > 3%)

---

## Step 8 — EOD Summary Output

```
## EOD Reflection — {YYYY-MM-DD}

### Portfolio Performance Today
| Metric | Value |
|---|---|
| Total Value | ¥{X} |
| Daily P&L | {±¥X} ({±X}%) |
| Total Return vs ¥{initial_capital} | {+/-X}% |
| Drawdown from Peak | {X}% |
| Cash | ¥{X} ({X}%) |

### Position Closes
| Code | Name | Close | Daily% | P&L% | Book Signal | Quality |
|------|------|-------|--------|------|-------------|---------|
| 600521 | 华鲁恒升 | ¥18.40 | +1.2% | +2.4% | BUY_PRESSURE | Strong close (78%) |

### Stop-Loss Status
{CLEAR / ⚠ list}

### Near-Stops to Watch Tonight
{list with distances}

### Key Signals Today
{List 2-3 notable book signals or candle patterns — brief, factual}

### Lessons (from reflect_and_learn)
{1-3 concrete, specific lessons for the lessons store}

### Tonight's Research Agenda
**Priority reviews**: {list positions needing evening analysis}
**New candidates**: {list sectors or names to screen tonight}
**Run tonight**: type "evening research" or "晚上研究" after 9 PM

### Snapshot Logged
Daily snapshot recorded to portfolio.json ✓
```

---

## Step 9 — Send Feishu Notification

The tool silently skips if `FEISHU_WEBHOOK` is not configured in `.env`.

```
title = "📊 收盘复盘 {YYYY-MM-DD}"

content = """
组合表现
今日盈亏: {±¥X} ({±X}%) | 总收益: {±X}% | 回撤: {X}%
持仓市值: ¥{X} | 现金: ¥{X} ({X}%)

持仓收盘
{For each position: {emoji} {name}({code}) {daily_pct}% 尾盘:{book_signal_cn}}

{If near_stops: ⚠️ 近止损: {list names and distances}}
{If any STRONG_DISTRIBUTION: 🔴 分布信号: {name} 今晚重点复盘}

今晚研究重点
{1-3 bullet points from tonight's agenda}

快照已记录 ✓ 今晚21:00 自动启动晚间研报
"""

send_feishu(type="post", title=title, content=content)
```

Book signal emoji:
- STRONG_ACCUMULATION → 🟢强吸筹
- BUY_PRESSURE → 🟢买盘
- BALANCED → ⚪平衡
- SELL_PRESSURE → 🔴卖压
- STRONG_DISTRIBUTION → 🔴强分布
