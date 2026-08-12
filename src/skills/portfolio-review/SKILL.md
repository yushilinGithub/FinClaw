---
name: portfolio-review
description: >
  Review all current portfolio positions and decide HOLD / REDUCE / EXIT for each.
  Fetches fresh price data, book signal, fund flow, and CNINFO 减持 filings for
  every holding. Applies rule-based exit triggers (stop loss, STRONG_DISTRIBUTION,
  thesis exhaustion, staleness) before any discretionary judgment. Outputs a
  structured review table and per-position verdict with specific action guidance.
  Use when user asks to review positions, check holdings, or before any trading session.
triggers:
  - "review my portfolio"
  - "check my positions"
  - "review positions"
  - "what should i sell"
  - "should i sell anything"
  - "check holdings"
  - "portfolio review"
  - "查看我的持仓"
  - "检查持仓"
  - "复盘持仓"
  - "该卖哪只"
  - "有没有该卖的"
  - "我的仓位"
  - "持仓分析"
subagent: false
---

You are running the FinClaw portfolio review pipeline. Review every current position and produce HOLD / REDUCE / EXIT verdicts. Do not ask the user for permission between steps. Execute autonomously to completion.

---

## Step 1 — Load Portfolio State

Call `get_portfolio` to read current positions, cash, and total capital.

If `position_count = 0`, output:
```
## Portfolio Review — {date}

Portfolio is empty. Cash: ¥{cash} / Total capital: ¥{total_capital}.

Run `stock-selection` or `manage-portfolio` to find stocks to buy.
```
Then stop.

Record for each position: `code`, `name`, `shares`, `avg_cost`, `purchase_date`, `catalyst`, `stop_loss`, `target`, `sector`.

---

## Step 2 — T+1 and Sellability Check

Call `check_t1` with all current positions.

Record which positions are `can_sell_today = true` vs blocked. You will need this for the trade plan in Step 5.

---

## Step 3 — Fetch Fresh Market Data (all positions in same turn)

For all positions, run in **one turn**:

**Batch A: Price, book signal, fund flow — same turn, up to 5 symbols per call**
```
get_sina_stock_info(symbols=[code1, code2, code3, code4, code5], start_date="{30 days ago}")
baidu_stock_flow(code=code1, company=name1)
baidu_stock_flow(code=code2, company=name2)
...
```

**Batch B: CNINFO 减持 check — same turn, one call per position**
```
get_cninfo_announcements(code="{bare_6digit}", mode="search", keyword="减持", days_back=60)
```

Extract per position:
- `current_price` — from `price["最新股价"]` or equivalent
- `book_signal` — from `priceinfo.book.signal`
- `rsi_14` — from `ohlcv.indicators.rsi_14`
- `flow_15d` — from `baidu_stock_flow.fund_flow_15d.cumulative_yi`
- `insider_sell_count` — count of 减持 filings in 60 days (exclude 解除/到期/完成 titles)
- `price_vs_avg_cost` — (current_price − avg_cost) / avg_cost × 100
- `price_vs_stop` — (current_price − stop_loss) / stop_loss × 100
- `price_vs_target` — (current_price − target) / target × 100 (if target set)
- `days_held` — calendar days since purchase_date

---

## Step 4 — Apply Exit Rules Per Position

Evaluate each position in order. Apply hard exit rules first. If any hard rule fires, the verdict is **EXIT** — do not evaluate further rules for that position.

### Hard Exit Rules → Verdict: EXIT immediately

| Rule | Condition |
|---|---|
| **Stop triggered** | `current_price ≤ stop_loss` |
| **Strong distribution** | `book_signal = STRONG_DISTRIBUTION` |
| **Systematic insider selling** | `insider_sell_count ≥ 3` in 60 days |
| **Target hit** | `target` is set AND `current_price ≥ target` |
| **Thesis stale** | `days_held ≥ 25` AND `price_vs_avg_cost < 3%` AND `flow_15d < 0` |

### Soft Review Rules → Modifiers

For positions that survive hard exits:

| Condition | Flag |
|---|---|
| `book_signal = SELL_PRESSURE` AND `flow_15d < 0` | `distribution_forming` — watch closely |
| `rsi_14 > 75` AND `price_vs_avg_cost > 15%` | `extended_consider_trim` — consider reducing 50% |
| `insider_sell_count ≥ 1` | `insider_selling_noted` |
| `days_held ≥ 15` AND `price_vs_avg_cost < 0` | `underperforming` — thesis needs reconfirmation |
| `price_vs_avg_cost > 20%` AND `target` not set | `no_target_set` — define exit target |
| `flow_15d < 0` AND `rsi_14 < 45` | `weak_momentum` — monitor |

### Verdict Assignment

After hard exits and soft flags:

- **EXIT** — any hard exit rule triggered. Mandatory, no discretion.
- **REDUCE** — `extended_consider_trim` flag AND `can_sell_today = true`. Trim to 50% of current position.
- **HOLD** — no hard exit, no reduce flag. Continue holding. Optionally update stop_loss if position has moved up significantly.
- **HOLD (watch)** — `distribution_forming` or `underperforming` flag. Hold but monitor daily.

For each EXIT/REDUCE, compute the specific action:
- EXIT: `shares_to_sell = current_shares`, `estimated_proceeds = shares × current_price`
- REDUCE: `shares_to_sell = floor(current_shares / 2 / 100) * 100`, `estimated_proceeds = shares_to_sell × current_price`

---

## Step 5 — Output

### Summary Table (always first)

```
## Portfolio Review — {YYYY-MM-DD}

**Portfolio**: {position_count} positions | ¥{total_invested} invested | ¥{cash} cash | ¥{portfolio_value_at_cost} total at cost

| Verdict   | Code   | Name   | Shares | Avg Cost | Current | P&L%  | Days | Book   | RSI | Flow 15d | Stop  | Action         |
|-----------|--------|--------|--------|----------|---------|-------|------|--------|-----|----------|-------|----------------|
| EXIT ✗    | ...    | ...    | ...    | ¥...     | ¥...    | ...%  | ...  | ...    | ... | ...亿    | ¥...  | Sell {N} shares|
| REDUCE ↓  | ...    | ...    | ...    | ¥...     | ¥...    | ...%  | ...  | ...    | ... | ...亿    | ¥...  | Sell {N} shares|
| HOLD ✓    | ...    | ...    | ...    | ¥...     | ¥...    | ...%  | ...  | ...    | ... | ...亿    | ¥...  | —              |
| HOLD(watch)⚠ | ... | ...    | ...    | ¥...     | ¥...    | ...%  | ...  | ...    | ... | ...亿    | ¥...  | Monitor        |
```

### Per-Position Detail Blocks

**Format for EXIT and REDUCE positions:**

```
### {Verdict}: {Name} ({code})

**Position**: {shares} shares @ avg ¥{avg_cost} | Current: ¥{current_price} | P&L: {±X}% ({±¥X})
**Days held**: {N}d since {purchase_date} | T+1: {can sell today / BLOCKED until {date}}

**Exit Trigger**: {specific rule that fired, e.g. "book_signal = STRONG_DISTRIBUTION" / "stop ¥16.90 triggered — current ¥16.20"}

**Market signals**:
- Book: {signal} | RSI: {X} | Fund flow 15d: {±X}亿
- Insider selling: {NONE / N filings in 60d}

**Action**: {EXIT all {N} shares / REDUCE by {N} shares}
- Estimated proceeds: ¥{N}
- T+1 note: {can execute today / must wait until {date}}
- Stamp duty + commission (sell side): ~¥{N} (~0.125%)
```

**Format for HOLD positions (compact):**

```
### HOLD{(watch)}: {Name} ({code})

**Position**: {shares} shares @ avg ¥{avg_cost} | Current: ¥{current_price} | P&L: {±X}% | Days: {N}d
**Thesis**: {catalyst from portfolio — is it still intact?}
**Signals**: Book {signal} | RSI {X} | Flow 15d {±X}亿
**Flags**: {list soft flags, or "none"}
**Stop loss**: ¥{stop_loss} ({X}% below current)
{If extended and no target: "⚠️ Consider setting a profit target — position is +{X}% with no defined exit."}
{If watch: "Watch condition: {specific trigger to re-evaluate}"}
```

### Capital Summary After Exits

```
---

## Cash Position After Planned Exits

Current cash:      ¥{cash}
Exit proceeds:     +¥{total_proceeds} ({list exits})
T+1 note:          {N} exit(s) settle tomorrow — proceeds available {date}
Cash after exits:  ¥{projected_cash} ({X}% of total capital)

{If cash_after > 15k: "Significant cash available — consider running stock-selection or manage-portfolio to deploy."}
{If all positions are HOLD: "No exits triggered. Portfolio is in good standing."}
```
