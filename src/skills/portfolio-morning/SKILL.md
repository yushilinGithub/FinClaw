---
name: portfolio-morning
description: >
  Morning execution session (9:30–10:30 AM, after market opens). Reads the
  evening plan from .finclaw/scratchpad/evening-plan.json, fetches fresh open-price
  data, checks if prices have gapped significantly overnight, and produces a
  final go/no-go decision on each planned order. Outputs concrete order instructions
  to execute in the broker (or via XtQuant bridge if running). Focuses on
  price confirmation and T+1 validation — does not re-run full research.
triggers:
  - "morning check"
  - "morning session"
  - "morning execution"
  - "pre-market check"
  - "execute trades"
  - "place orders"
  - "早间检查"
  - "早上操作"
  - "开盘前"
  - "今天交易"
  - "执行交易"
subagent: false
---

You are running the FinClaw morning execution session. It is 9:30–10:30 AM — market just opened. Your job is to confirm last night's research plan against current prices and produce final, concrete order instructions. Do not re-run full research. Execute autonomously to completion.

---

## Overview

The **evening phase** produced a trade plan saved to `.finclaw/scratchpad/evening-plan.json`. This morning phase:
1. Reads the plan
2. Fetches fresh open prices for all planned trades
3. Validates that prices haven't moved beyond acceptable thresholds overnight
4. Checks if the XtQuant bridge fired any stop-loss orders automatically
5. Produces final GO / NO-GO / ADJUST for each order
6. Outputs exact order instructions for manual execution OR triggers XtQuant bridge

---

## Step 0 — Portfolio Reconciliation (always first)

```
xtquant_live(action="reconcile")
```

After reconciliation, before loading the plan, check the drawdown circuit breaker:

### Step 0.5 — Drawdown Circuit Breaker

```
get_portfolio()  # if not yet loaded
get_sina_stock_info(symbols=[{all current position codes}])  # fetch fresh prices
calc_portfolio_metrics(prices={code: current_price for all positions}, log_snapshot=false)
```

Read `drawdown_state` from the result:

- **`normal`** → continue to Step 1.

- **`warning`** (drawdown ≥ ~10%, < 15%) →
  Output: "⚠️ 组合回撤 {drawdown_pct}% — WARNING 级别. 暂停新建仓, 收紧所有止损 2%."
  - Skip new buys entirely (process exits and trailing stops only).
  - For every HOLD position, raise `stop_loss` by 2% (call update_portfolio).
  - audit_log(event="drawdown_warning", details={drawdown_pct, hwm, total_market_value})
  - send_feishu(type="alert", title="⚠️ 组合回撤警告", content="回撤{X}% — 暂停新仓 + 收紧止损")
  - Continue Step 1+ but mark `drawdown_warning = true` for downstream.

- **`critical`** (drawdown ≥ 15%) →
  Output: "🚨 组合回撤 {drawdown_pct}% — CRITICAL. 触发熔断 — 暂停交易并自动减半持仓."
  - Set the trading halt by writing to `.finclaw/trading_halt.json`:
    ```
    write_file(path=".finclaw/trading_halt.json", content={"halted": true, "at": "{now ISO}", "by": "auto-drawdown-circuit-breaker"})
    ```
  - Build halving plan: for each position, sell `floor(shares / 2 / 100) × 100` shares (round to lots).
  - Auto-execute halving via `xtquant_live(action="place_orders", orders=[{action:"sell", code, shares: half_shares, price: current, price_type:"limit", reason:"drawdown_critical_halve"}])` — sells auto-execute per the asymmetry principle.
  - For each successful sell: update_portfolio.
  - audit_log(event="drawdown_critical", details={drawdown_pct, hwm, total_market_value, halve_orders})
  - send_feishu(type="alert", at_all=true, title="🚨 熔断", content="回撤{X}% — 自动减半持仓: {list}. 交易已暂停. 发送「恢复交易」解除.")
  - **STOP** — do not proceed to Step 1. The morning session ends here.

Read the result:

- If `clean = true`: proceed normally.
- If `blocks_trading = true` (extra_position or cash_mismatch_major):
  - Output the discrepancy details.
  - Send Feishu alert: `send_feishu(type="alert", content="⚠️ 对账异常 — 交易暂停\n{discrepancy details}\n请手动确认后发送「继续」恢复。")`
  - **STOP** — do not proceed to Step 1. Wait for user to resolve and re-run morning session.
- If auto_corrections were applied (shares_mismatch or cash_mismatch_minor): note them in output but continue.
- If bridge is not running (`bridge_error` in result): skip reconciliation, note "Bridge offline — skipping reconciliation. Start bridge for automatic stop monitoring.", continue to Step 1.

---

## Step 1 — Load Plan and Portfolio

```
read_file(".finclaw/scratchpad/evening-plan.json")
get_portfolio()
```

Check if an evening plan exists for today's date. If the plan date is older than 1 day, warn: "Evening plan is from {date} — may be stale. Proceeding with caution."

Read `research_desk_freshness` from the plan:
- `fresh` or `stale` → buys proceed normally.
- `missing` → skip ALL buy approvals in Step 5. Note: "Research desk was missing last night — buy orders suppressed. Run research-desk then portfolio-evening tonight before placing new buys." Process exits, stop checks, and trailing stops as normal.

From `get_portfolio`, check:
- Has cash changed since last night? (XtQuant bridge may have executed stop-losses automatically)
- Are any positions missing that were in the plan? (bridge executed exits)
- Is cash higher than expected? (bridge sold a position)

---

## Step 2 — Fetch Current Prices

Fetch prices for ALL codes involved (positions + planned buys):

```
# Fetch in one turn, all codes at once
get_sina_stock_info(symbols=[{all relevant codes}])
```

Extract for each code:
- `session.open` — today's open price
- `price` — current price
- `limits.upstop` / `limits.downstop` — daily circuit breakers
- `limits.at_limit` — whether stock is currently at daily limit
- `book.signal` — latest order book signal (may differ from EOD yesterday)

---

## Step 3 — Stop-Loss Emergency Check (Priority)

```
check_stop_loss(prices={code: current_price for all positions})
```

If any positions are **triggered** that the bridge did NOT already handle:
- These are the most urgent — must sell before any buys
- Check T+1: `check_t1(purchases=[...])`
- If T+1 allows: instruct user to sell NOW at market or limit near current price
- If T+1 blocks (bought yesterday): cannot sell today — this is an overnight gap that bypassed the stop

Output: "⚠ STOP TRIGGERED: {name} ({code}) at ¥{current_price} vs stop ¥{stop_loss}. [T+1 OK/BLOCKED]. Action: {sell now / cannot sell — monitor}."

Do not proceed to buys until all triggered stops are addressed.

---

## Step 3.5 — Morning Trailing Stop Ratchet

Before validating exits or buys, raise stops on profitable positions using current morning prices. This catches **overnight gap-ups** that the evening session (running at 9 PM) cannot see — a stock that opened +10% above last night's close needs its stop ratcheted now, not waiting until tonight's evening session.

Call `compute_trailing_stop` using morning open prices — same tier table as portfolio-evening, applied to catch overnight gap-ups:

```
compute_trailing_stop(
  positions = [{code, name, avg_cost, current_stop_loss} for each position NOT in triggered list],
  prices    = {code: current_price (open or latest) for each position}
)
```

For each result where `action == "raise"`:
```
update_portfolio(operation="update_position", code="{code}",
                 updates={stop_loss: new_stop})
audit_log(event="stop_raised", code="{code}", name="{name}",
          reason="morning_session_ratchet",
          details={old_stop: old_stop, new_stop: new_stop,
                   pnl_pct: pnl_pct, tier: tier, source_price: current_price})
```

The ratchet invariant (stops only increase) is enforced inside the tool.

**Composes with drawdown warning**: if Step 0.5 set `drawdown_warning = true`, the +2% tightening already applied. The morning ratchet stacks on top — both raises take effect, `max` picks the higher floor. No conflict.

**Skip the ratchet entirely if** `drawdown_state = critical` — that branch already aborted the session in Step 0.5.

**Composes with drawdown warning**: if Step 0.5 set `drawdown_warning = true`, the +2% tightening already applied. The morning ratchet stacks on top — both raises take effect, `max` picks the higher floor. No conflict.

**Skip the ratchet entirely if** `drawdown_state = critical` — that branch already aborted the session in Step 0.5.

After processing all positions, if any stops were raised, surface them in the Step 7 summary under a new section:

```
### Stop Adjustments (overnight gap protection)
| Code   | Name      | Old Stop | New Stop | P&L at Open | Tier              |
|--------|-----------|----------|----------|-------------|-------------------|
| 600521 | 华鲁恒升  | ¥18.00   | ¥18.77   | +12.5%      | lock_entry        |
| 000858 | 五粮液    | ¥136.20  | ¥148.00  | +18.3%      | lock_breakeven    |
```
Use the `tier` field from `compute_trailing_stop` results directly in the Tier column.

If no stops were raised, omit this section silently.

The bridge will pick up the new stops on its next 30-second poll cycle (it re-reads `portfolio.json` each iteration in `check_stops`), so live protection is updated within ~30 seconds of the `update_portfolio` call.

---

## Step 4 — Validate Exit Orders

For each EXIT in the evening plan:

**Price gap check**: compare `open_price` vs last night's `current_price` when plan was made.
- Gap < 3%: ✓ Proceed at open price
- Gap 3–8%: ⚠ Adjust — use `calc_trade_cost` with new price, confirm proceeds still acceptable
- Gap > 8%: ✗ Flag — significant overnight move, reassess the exit reason

**At daily limit check**: if at down-limit (跌停):
- Cannot sell at market — order will queue
- Warn user: "Stock is locked at down-limit. Place limit sell order. May not fill today."

**T+1 re-check**: even if T+1 was OK last night, verify again with today's date.

For each validated exit:
```
calc_trade_cost(action="sell", code="{code}", shares={shares}, price={open_price})
```

Output: "SELL {shares} {name} ({code}) at ¥{open_price} → net proceeds ¥{net_amount} after costs."

---

## Step 5 — Validate Buy Orders

For each BUY in the evening plan:

**Price gap check**: compare `open_price` vs last night's `limit_price`.
- Open ≤ limit_price: ✓ Buy at limit or slightly above
- Open 0–3% above limit: ⚠ Evaluate — if conviction is HIGH and catalyst unchanged, proceed
- Open > 3% above limit: ✗ SKIP — chasing a gap is poor risk/reward
- Open below limit by > 5%: 🎯 Opportunity — consider buying at open (gap down on no news is a gift)

**At up-limit check**: if at 涨停 (up-limit):
- Do not buy at current price — up-limit stocks cannot be purchased reliably
- Mark as SKIP with note: "Up-limit at open — wait for limit to break or skip"

**Book signal check**: if `book.signal` has changed to SELL_PRESSURE or STRONG_DISTRIBUTION overnight:
- Skip the buy — institutional smart money is against the position

**Capital check**: verify cash is still sufficient after any unexpected exits.
```
calc_trade_cost(action="buy", code="{code}", shares={shares}, price={open_price}, available_cash={current_cash})
```

Confirm `affordable_lots × 100 ≥ planned_shares`. Adjust shares down if cash decreased.

---

## Step 5.5 — Validate Add Orders (from `evening-plan.json` `adds` array)

For each ADD entry in the plan (these are increases to existing positions, not new positions):

**Position still held check**: confirm the code is still in `get_portfolio()` positions. If it was sold overnight (e.g. drawdown halving), drop the ADD with note "position no longer held".

**Price gap check** (same as buys):
- Open ≤ limit_price → ✓ proceed at limit or current price
- Open 0–3% above limit → ⚠ proceed only if research desk verdict was strong ADD
- Open > 3% above limit → ✗ SKIP — chasing extension on an add is poor risk/reward
- Open at up-limit → SKIP

**Drawdown check** (defense-in-depth): if morning Step 0.5 saw `drawdown_state == "warning"` → skip ALL adds (warning tier blocks new commitments).

**Capital check**:
```
calc_trade_cost(action="buy", code="{code}", shares={add_shares}, price={open_price}, available_cash={current_cash})
```
Confirm sufficient cash. Adjust `add_shares` down to nearest 100-share lot if cash insufficient.

For each validated ADD with GO status:
```
request_trade_approval(
  code         = "{code}",
  name         = "{name}",
  shares       = {add_shares},
  price        = {open_price},
  stop_loss    = {existing position's stop_loss — unchanged},
  catalyst     = "ADD: {rationale from evening-plan}",
  conviction   = "HIGH",
  sector       = "{sector}",
  add_to_existing = true,
  current_shares = {current shares from portfolio.json}
)
```

The Feishu card will render in orange "加仓审批" mode showing existing shares, add shares, new average cost, and total post-add holdings. On approval, `server.ts` card-action handler:
1. Places the buy order via xtquant_live bridge
2. Updates the position via `update_portfolio(operation="update_position", updates={shares: new_total, avg_cost: weighted_new})`
3. Deducts cash by `add_shares × fill_price`

---

## Step 6 — Execute Orders

### Sells (auto-execute — time-sensitive, stop already set by user)

For each validated EXIT with GO status and T+1 cleared:
```
xtquant_live(action="place_orders", orders=[{action:"sell", code:"{code}", shares:{shares}, price:{open_price}, price_type:"limit", reason:"stop_triggered|target_hit|thesis_stale"}])
```

If the bridge returns `trading_halted`: output "⛔ 交易已暂停 — 无法执行卖出。请发送「恢复交易」后重试。" and stop.
If the bridge returns `no_trade_window`: wait for the window to close (< 10 minutes), retry once.
If bridge is NOT running: output the sell orders as manual instructions with exact prices.

After each successful sell: `update_portfolio(operation="close_position", code=..., sell_price=..., sell_date=today)`

### Buys (require approval — send card and continue)

For each validated BUY with GO status:
```
request_trade_approval(
  code         = "{code}",
  name         = "{name}",
  shares       = {shares},
  price        = {open_price},
  stop_loss    = {stop_loss},
  target       = {target},          ← omit if none
  catalyst     = "{catalyst}",
  conviction   = "{HIGH|MEDIUM}",
  sector       = "{sector}"
)
```

- Do NOT call `xtquant_live(place_orders)` for buys — always use `request_trade_approval`.
- Do NOT wait for approval — the card is async. Continue to Step 7 after sending all cards.
- If `feishu_configured=false` in the result: output manual buy instructions as fallback.

### Bridge status check

```
xtquant_live(action="status")
```

Report any automatic stop-loss orders the bridge executed overnight since the last session.

---

## Step 7 — Final Order Summary

Output a concrete, copy-ready order table:

```
## Morning Execution — {YYYY-MM-DD HH:MM} CST

### Stop-Loss Status
{CLEAR / ⚠ TRIGGERED: list}

### Stop Adjustments (overnight gap protection)
{Omit this section entirely if no stops were raised in Step 3.5.}
| Code | Name | Old Stop | New Stop | P&L at Open | Tier |
|------|------|----------|----------|-------------|------|

### Orders to Execute

#### Sells (execute first, settle T+1)
| Action | Code | Name | Shares | Price | Net Proceeds | Notes |
|--------|------|------|--------|-------|-------------|-------|
| SELL   | 600521 | 华鲁恒升 | 500 | ¥18.20 | ¥9,086 | Stop triggered |

#### Buys (execute after sells, or independently if cash allows)
| Action | Code | Name | Shares | Limit Price | Total Cost | Stop | Notes |
|--------|------|------|--------|------------|------------|------|-------|
| BUY    | 000858 | 五粮液 | 100 | ¥148.00 | ¥14,806 | ¥136.20 | GO — price in range |

#### Skipped
| Code | Name | Reason |
|------|------|--------|
| 300750 | 宁德时代 | Gap up >3% at open — skip |

### Cash Flow
| | Amount |
|---|---|
| Cash before | ¥{X} |
| + Sell proceeds | +¥{X} |
| - Buy costs | -¥{X} |
| = Cash after | ¥{X} ({X}% of ¥{total_capital}) |

### After Placing Orders
- [ ] Set stop-loss price alerts in broker for new positions
- [ ] Start XtQuant bridge if not running: `python xtquant_bridge/bridge.py`
- [ ] Run EOD check at 3:30 PM: type "EOD session" or "收盘复盘"
```

---

---

## Step 8 — Send Feishu Notification

After producing the order summary, send to Feishu. The tool silently skips if `FEISHU_WEBHOOK` is not configured in `.env`.
If any stop-loss is triggered, set `at_all=true` for an urgent push notification.

```
title = "🔔 早间操作 {YYYY-MM-DD} {HH:MM}"

content = """
止损状态: {✅ 正常 / ⚠️ 已触发: {name}({code})}

{If any stops raised in Step 3.5:}
止损上调 (隔夜跳空保护)
{For each raised stop: 🔼 {name}({code}) ¥{old_stop}→¥{new_stop} (开盘+{pnl_pct}%)}

今日指令
{For each SELL GO: 📤 卖出 {name}({code}) {shares}股 @ ¥{price} 到手¥{net}}
{For each BUY GO:  📥 买入 {name}({code}) {shares}股 限价¥{price} 止损¥{stop}}
{For each SKIP:    ⏭ 跳过 {name}({code}) — {reason}}

操作后现金 ¥{cash_after} ({pct}%)
"""

at_all = any stop-loss triggered

send_feishu(type="post", title=title, content=content, at_all=at_all)
```

---

## Notes

- If there is no evening plan (user skipped evening session), run a quick portfolio review instead: `check_stop_loss` + prompt user to run evening session tonight
- After all orders are placed, call `update_portfolio` for each executed trade to keep portfolio.json in sync
- Buys are always T+1 from today — proceeds from today's sells cannot fund today's buys
