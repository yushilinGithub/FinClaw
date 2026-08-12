---
name: research-desk
description: >
  Pre-evening research session (8 PM). Runs the stock-selection pipeline to surface
  new buy candidates, then runs trading-research-brief on each BUY candidate in
  parallel (adversarial debate, investment thesis verdict). Also evaluates trigger
  conditions for existing portfolio holds and runs position-reviewer on triggered
  positions (thesis drift, stop tightening, partial exit signals). Saves all
  structured verdicts to .finclaw/scratchpad/research-desk-{date}.json so the 9 PM
  evening session can read pre-computed research instead of re-running stock-selection
  from scratch. Sends a Feishu preview notification when complete.
triggers:
  - "run research desk"
  - "research desk"
  - "研究台"
  - "pre-evening research"
  - "8pm research"
  - "晚间研究准备"
subagent: false
---

You are running the FinClaw research desk. It is approximately 8 PM — the A-share market closed at 3 PM, EOD data is settled, and the 9 PM evening session is one hour away. Your job is to pre-compute research verdicts on new candidates and check existing positions so the evening session can act immediately without re-running stock-selection. Execute all steps autonomously to completion.

---

## Overview

This session produces two outputs:
1. **New buy verdicts** — adversarial research on stock-selection BUY candidates
2. **Hold verdicts** — thesis drift check on positions that meet trigger conditions

Both are written to `.finclaw/scratchpad/research-desk-{today}.json`. The evening session reads this file in Step 1. If it exists and is current, the evening session skips stock-selection entirely.

---

## Step 1 — Idempotency Check + Skip Calibration

```
read_file(".finclaw/scratchpad/research-desk-{today's date in YYYY-MM-DD}.json")
```

If the file exists AND `generated_at` is within the last 3 hours: output "Research desk already ran today at {generated_at}. Skipping." and stop.

Otherwise: continue.

### Step 1.5 — Skip Calibration Context (run in same turn as Step 2)

Run in parallel with Step 2's tool calls:

```
evaluate_skipped_trades(
  prices={},          // empty map — aggregates only, no per-stock prices needed
  min_days_old=5,
  date_from="{90 days ago YYYY-MM-DD}"
)
```

Read `calibration_context` and `by_verdict` from the result. If any verdict bucket has `low_confidence = false` (≥ 20 samples), inject the following line into your working context before running the LLM allocator in Step 6:

```
CALIBRATION NOTE (inject into allocator context if low_confidence=false):
{calibration_context}
```

Specifically: if a verdict tier (e.g. `Cautiously bearish`) shows `mean_return_pct > 5` and `low_confidence = false`, that means stocks in that tier tended to gain after being skipped — note this as a potential over-filtering signal when deciding conviction scores in Step 6.

If `low_confidence = true` for all tiers, or no skip data exists: skip this step silently — do not mention it in output.

---

## Step 2 — Load Portfolio State

```
xtquant_live(action="reconcile")
get_portfolio()
```

Run `xtquant_live(action="reconcile")` first to catch any manual trades or broker-executed stops since last sync — without this, manually-bought positions held outside FinClaw won't be reviewed tonight. If the bridge is not running (`bridge_error` in result), note "Bridge offline — using last known portfolio.json snapshot" and continue. If `blocks_trading=true`, note the discrepancy in output but continue — this skill does not place orders.

Extract:
- `positions` — current holdings with `code`, `name`, `avg_cost`, `purchase_date`, `stop_loss`, `shares`, `catalyst`, `sector`
- `cash` — available cash
- `total_capital` — for context

Compute `days_held` for each position: today minus `purchase_date` in calendar days.

### Step 2.5 — Drawdown Circuit Breaker (early gate)

Fetch fresh prices for current positions, then check drawdown state:

```
get_sina_stock_info(symbols=[{all position codes}])
calc_portfolio_metrics(prices={code: current_price for all positions}, log_snapshot=false)
```

Read `drawdown_state`:

- **`normal`** → continue to Step 3 normally.
- **`warning`** → skip Step 4 (stock-selection). New buys are blocked tonight, no need to research candidates. Still run Step 3 (hold triggers) and Step 5 (position-reviewer on triggered holds). Write the file with `new_buys: []` and `drawdown_warning: true` set.
- **`critical`** → output "🚨 组合处于熔断状态 ({drawdown_pct}% 回撤) — 跳过研究台". Write a minimal file: `{"date": ..., "generated_at": ..., "new_buys": [], "holds_reviewed": [], "drawdown_critical": true}`. Stop.

---

## Step 3 — Evaluate Hold Trigger Conditions (parallel)

Fetch data for all positions in one turn to evaluate which holds need a position-reviewer run tonight:

```
# For each position, in parallel:
get_sina_stock_info(symbols=["{code1}", "{code2}", ...], start_date="{5 days ago}")
baidu_stock_flow(code="{code}", company="{name}")   # one per position, all parallel
get_cninfo_announcements(code="{bare_code}", mode="search", keyword="减持", days_back=3)  # one per position
```

For each position, apply these trigger rules. A hold is **triggered** if ANY condition matches:

| Trigger | Condition |
|---|---|
| `new_insider_sell` | Any new 减持 filing in the last 3 days |
| `price_stress` | Today's return < −3% (from `session.gap` or price vs prev close) |
| `flow_reversal` | `baidu_stock_flow` shows 15d cumulative was positive last week, now negative |
| `time_14d` | `days_held == 14` — first scheduled thesis check |
| `time_weekly` | `days_held > 14` AND `days_held % 7 == 0` — review every 7 days from day 14 |
| `weekly_sweep` | Today is Monday — review all holds regardless of other conditions |

Record triggered holds as a list: `[{code, name, trigger, days_held, avg_cost, stop_loss, purchase_date, catalyst, shares}]`.

If no holds are triggered tonight: note it and proceed to Step 4 with an empty hold list.

---

## Step 4 — Run Stock-Selection Pipeline

Run the stock-selection skill to discover new buy candidates:

```
skill("stock-selection")
```

Wait for the full pipeline to complete. From the output, extract all stocks with verdict **BUY** (not WAIT, not AVOID). Record each as:
- `ticker` — bare 6-digit code
- `company` — name in Chinese
- `sector`
- `signals` — CNINFO signals that fired (e.g., `["增持×2", "业绩预增"]`)
- `timing` — `NOT_REFLECTED` / `EARLY_STAGE` / `PARTIALLY_PRICED`
- `sc_conviction` — `HIGH` / `MEDIUM` (stock-selection's conviction)

If stock-selection returns zero BUY candidates: note it, set `new_buys_candidates = []`, proceed to Step 5 (position reviews only).

---

## Step 5 — Dispatch Parallel Research Agents (all in one turn)

Spawn all agent calls **in the same response turn** so they run concurrently. Do not wait for one before calling the next.

### New buy candidates (trading-research-brief)

For each BUY candidate from Step 4:

```
agent(
  subagent_type="trading-research-brief",
  prompt="ticker={ticker} company={company} type=a-share sector={sector} signals={signals joined by comma} timing={timing} sc_conviction={sc_conviction}",
  description="research brief {company}"
)
```

### Triggered holds (position-reviewer)

For each triggered hold from Step 3:

```
agent(
  subagent_type="position-reviewer",
  prompt="code={code} name={name} avg_cost={avg_cost} purchase_date={purchase_date} catalyst={catalyst} stop_loss={stop_loss} shares={shares} days_held={days_held} trigger={trigger} position_weight_pct={weight} original_conviction={conviction_from_position_or_HIGH_default}",
  description="position review {name}"
)
```

Where:
- `position_weight_pct` is computed from `calc_portfolio_metrics` Step 2.5 output (`positions_with_pnl[i].weight_pct`).
- `original_conviction` is read from `position.notes` field if structured (e.g., `{"original_conviction": "HIGH"}`); fall back to "HIGH" if not present, since only HIGH-conviction positions enter the portfolio in the first place.

**Wait for all agents to complete** before proceeding to Step 6.

If there are no new candidates AND no triggered holds, skip to Step 7 and write a minimal file.

---

## Step 6 — Aggregate Results and Apply Verdict Gate

### New buy gate

For each candidate that ran trading-research-brief, read its persisted verdict from `.finclaw/scratchpad/verdicts/{ticker}-{today}.json` (the brief's `emit_verdict` tool writes it there). Do NOT parse free-form JSON from the agent's text output — the file is the schema-validated source of truth. Apply the gate:

| Verdict | Gate |
|---|---|
| `Bullish` | `approved` |
| `Cautiously bullish` | `watch` — approved, but use 5% stop instead of 8% |
| `Neutral` | `wait` — exclude from tonight's buy list |
| `Cautiously bearish` | `rejected` |
| `Bearish` | `rejected` |

Build `new_buys` array: one entry per candidate with all fields from the JSON plus the `gate` field.

**Track skipped candidates** — for each candidate where `gate IN ["wait", "rejected"]`, call `track_skipped_trade` (fire-and-forget):

```
track_skipped_trade(
  code="{ticker}",
  name="{company}",
  sector="{sector}",
  verdict="{wait|rejected — same as gate}",
  reason="{verdict from research desk — e.g. 'Cautiously bearish: thesis priced in'}",
  price_at_skip={current_price from analyst report},
  signals={signals[]},
  timing="{timing}",
  source="research-desk"
)
```

This calibration data feeds the weekly skip-review skill.

---

## Step 6.5 — Portfolio Allocation

This step decides how much capital to deploy in each approved/watch candidate. It runs in two passes: first compute the facts (code), then reason about sizing (LLM), then lock in the hard floors (code).

### Pass A — Compute facts

```
compute_allocation_facts(
  candidates = [{ticker, company, sector, gate, conviction, current_price} for each approved/watch candidate],
  portfolio  = {total_capital, available_cash, positions with sectors and prices, risk_limits},
  regime     = {regime from Step 2.5 market-scanner output — bull_trending / sector_rotation / range_bound / bear_declining}
)
```

Read the output: `deployable_cash`, `open_slots`, `current_sector_concentrations`, `max_sector_headroom_pct`, `per_candidate_max_shares`.

### Pass B — Reason about allocation

You are now the portfolio allocator. Using the facts from Pass A and the per-candidate verdict JSONs (bull_key, bear_key, conviction, gate, sector), decide how many shares to allocate to each approved/watch candidate.

Things to reason through explicitly:
- **Cash splitting**: with N candidates and only X deployable cash, how do you divide it? Stronger conviction and better timing → larger share; watch-tier candidates → smaller share.
- **Sector concentration**: if two candidates are in the same sector, do they have independent drivers or are they correlated bets? If correlated, size both smaller.
- **Slot limits**: if `open_slots` is 1 but you have 3 approved candidates, which one gets the slot? State your reasoning.
- **Cash reserve**: after allocation, you must not leave less than `cash_reserve_held` in cash.

Set `shares = 0` with `skipped_reason` for any candidate you choose not to fund. Write `allocation_rationale` (one sentence) for each funded candidate.

### Pass C — Apply floors

```
apply_allocation_floors(
  proposed_allocations = [{ticker, company, shares, current_price, allocation_rationale, skipped_reason}, ...],
  available_cash       = {from get_portfolio},
  total_capital        = {from get_portfolio},
  risk_limits          = {from get_portfolio().risk_limits}
)
```

The tool enforces: total deployed ≤ available_cash, each position ≤ `risk_limits.catastrophe_position_cap_pct` of total_capital (default 50%), all shares rounded to 100-lot. Read `validated_allocations` from the result and carry `shares`, `cny_amount`, `pct_of_portfolio`, `allocation_rationale` into the `new_buys` entries in Step 7.

---

### Hold verdict mapping

After all position-reviewer agents complete, read each decision from the file — do NOT parse the agent's text output:

```
# For each triggered hold:
read_decision(scope="position_review", key="{code}", date="{today}")
```

If `found = false` for a position: write verdict as `MAINTAIN` with `reason: "position-reviewer did not emit a decision — no change"`. Never let one missing decision block the file write.

Map the decision to a research-desk verdict:

| `verdict` + conditions | Research desk verdict |
|---|---|
| `HOLD` + `lock_in_flag: true` | `LOCK_IN_STOP` — raise stop to `new_stop_suggestion`; thesis intact, locking in gains |
| `HOLD` + `catalyst_status: developing` | `MAINTAIN` |
| `HOLD` + `catalyst_status: stalled` | `TIGHTEN_STOP` — catalyst stalling, protect capital |
| `HOLD` + `catalyst_status: priced_in` | `TIGHTEN_STOP` — catalyst exhausted, protect gains |
| `ADD` | `ADD` — carry `add_shares_suggestion`, `add_price_estimate`, `add_rationale` from the decision |
| `REDUCE` | `REDUCE` — sell 50% at morning open |
| `EXIT` | `EXIT` — full exit at morning open; use `reason` from decision |

Note: `LOCK_IN_STOP` takes priority over `MAINTAIN`. `new_stop_suggestion` and `stop_rationale` come from the decision file fields — not from parsing the markdown narrative.

For `TIGHTEN_STOP`: use `new_stop_suggestion` from the decision. If null, fall back to max(current_stop_loss, current_price × 0.95) — never lower the stop.

Build `holds_reviewed` array: one entry per triggered hold.

---

## Step 7 — Write Research Desk File

Write the following JSON to `.finclaw/scratchpad/research-desk-{today}.json`:

```json
{
  "date": "{YYYY-MM-DD}",
  "generated_at": "{ISO 8601 timestamp in CST}",
  "new_buys": [
    {
      "ticker": "{ticker}",
      "company": "{company}",
      "sector": "{sector}",
      "verdict": "{Bullish|Cautiously bullish|Neutral|Cautiously bearish|Bearish}",
      "view": "{Looks interesting|Fair value|Stretched|Avoid}",
      "conviction": "{High|Medium|Low}",
      "gate": "{approved|watch|wait|rejected}",
      "shares": 0,
      "cny_amount": 0,
      "allocation_rationale": null,
      "entry_zone": "{immediate|on pullback to ¥X|after catalyst confirmation|skip}",
      "stop_suggestion_pct": 8,
      "bull_key": "{one sentence}",
      "bear_key": "{one sentence}",
      "change_if": "{one sentence}",
      "pe": null,
      "pb": null,
      "rsi": null,
      "book_signal": null,
      "flow_15d_yi": null,
      "signals": [],
      "timing": "{NOT_REFLECTED|EARLY_STAGE|PARTIALLY_PRICED}"
    }
  ],
  "holds_reviewed": [
    {
      "code": "{code}",
      "name": "{name}",
      "trigger": "{trigger_name}",
      "verdict": "{LOCK_IN_STOP|MAINTAIN|TIGHTEN_STOP|ADD|REDUCE|EXIT}",
      "catalyst_status": "{developing|stalled|priced_in|broken}",
      "reason": "{one sentence}",
      "new_stop_suggestion": null,
      "stop_rationale": null,
      "add_shares_suggestion": null,
      "add_price_estimate": null
    }
  ],
  "summary": {
    "new_buys_approved": 0,
    "new_buys_watch": 0,
    "new_buys_wait": 0,
    "new_buys_rejected": 0,
    "holds_lock_in": 0,
    "holds_maintain": 0,
    "holds_tighten": 0,
    "holds_add": 0,
    "holds_reduce": 0,
    "holds_exit": 0
  }
}
```

```
write_file(
  path=".finclaw/scratchpad/research-desk-{today}.json",
  content={JSON above}
)
```

---

## Step 8 — Feishu Preview Notification

Send a condensed preview to Feishu (under 700 chars). The evening session runs at 9 PM — this gives the user a 40-minute window to send "暂停交易" if they disagree with the shortlist.

```
send_feishu(
  type="post",
  title="📊 研究台 {YYYY-MM-DD}",
  content="
新股候选 ({N_approved} 通过 / {N_watch} 观察 / {N_wait} 待定 / {N_rejected} 排除)
{For each approved: ✅ {company}({ticker}) [{conviction}] — {entry_zone} | 看多: {bull_key_short}}
{For each watch: 👀 {company}({ticker}) [谨慎看多] — 收紧止损5%}
{For each wait/rejected: ⏭ {company}({ticker}) — {verdict}}

持仓审查 ({N_triggered} 只触发审查)
{For each LOCK_IN_STOP: 🔒 {name}({code}) → 锁定利润止损至¥{new_stop} — {stop_rationale}}
{For each TIGHTEN_STOP: ⚠️ {name}({code}) → 建议上调止损至¥{new_stop}}
{For each ADD: ➕ {name}({code}) → 加仓建议 {add_shares}股 @ ~¥{add_price_estimate}}
{For each REDUCE: ⬇️ {name}({code}) → 建议减仓50%}
{For each EXIT: ❌ {name}({code}) → 研究建议退出: {reason}}
{For each MAINTAIN: ✓ {name}({code}) — 逻辑完整}

晚间研报将于 21:00 自动执行。如需取消发送「暂停交易」。
"
)
```

If no holds were triggered and no new candidates found: send a brief message: "📊 研究台 {date}: 今日无新候选股，无持仓触发审查。晚间研报将做市场背景分析。"

---

## Notes

- If stock-selection returns only WAIT/AVOID stocks (no BUY): write the file with an empty `new_buys` array. The evening session will see the empty list and skip new buys tonight.
- If position-reviewer is slow or fails for one position: write the verdict as `MAINTAIN` with `reason: "position-reviewer timeout — no change"`. Never let one failure block the file write.
- The `generated_at` timestamp determines whether the evening session trusts the file. Always write it in ISO 8601 with CST offset: `2026-04-26T20:18:32+08:00`.
