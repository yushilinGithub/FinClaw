---
name: skip-review
description: >
  Weekly calibration review. Reads the last 30 days of skipped trades
  (.finclaw/scratchpad/skipped-trades.jsonl), fetches current prices for each,
  computes return since skip, and compares to actually-bought positions over
  the same period. Produces a calibration summary: did our WAIT bucket
  underperform our BUY bucket? Did AVOID stocks correctly avoid losses? Writes
  the summary to .finclaw/memory/skip-calibration-{YYYY-MM}.md so it gets
  indexed by memory_search and can inform future gate decisions. Runs Sunday
  evenings — the weekend gives time for a representative price read.
triggers:
  - "skip review"
  - "skipped trades review"
  - "calibrate gate"
  - "复盘错失"
  - "错失复盘"
  - "周复盘"
subagent: false
---

You are running the FinClaw weekly skip-review session. It is Sunday evening — the trading week is closed and stocks have had time to move enough for outcomes to be informative. Execute autonomously to completion.

---

## Overview

Every WAIT and AVOID verdict from `stock-selection` and `research-desk` was logged with the price at skip time. This session reads them all back, fetches current prices, and computes outcomes. The goal is **calibration**: are we filtering out winners (bad) or correctly avoiding losers (good)?

The summary is written to `.finclaw/memory/skip-calibration-{YYYY-MM}.md` which is indexed by memory_search — future evening sessions will see it when scanning similar stocks.

---

## Step 1 — Load Data and Fetch Prices

```
get_portfolio()
```

From `get_portfolio`, extract `trade_history` — the list of actual BUYs over the last 30 days. This is the comparison set (the BUY bucket).

Collect all unique codes from `trade_history` (action="buy", last 30 days). Batch into groups of 5 and fetch current prices in parallel:

```
get_sina_stock_info(symbols=[code1, code2, ...])
```

Build a `prices` map: `{code: current_price}` for all bought stocks.

---

## Step 2 — Evaluate Skipped Trades (tool-computed)

```
evaluate_skipped_trades(
  prices={...prices map from Step 1 + all skip codes},
  min_days_old=5,
  date_from="{30 days ago YYYY-MM-DD}"
)
```

Before calling, also fetch current prices for all skip codes (from `skips_missing_price` preview — make one `get_sina_stock_info` call for any skip codes not already in your prices map from Step 1, batched into groups of 5).

The tool returns:
- `by_verdict` — aggregates per verdict tier (count, mean_return_pct, win_rate_pct, low_confidence)
- `by_source` — aggregates per source skill
- `per_stock` — individual outcomes (code, name, verdict, return_pct, trading_days_held)
- `calibration_context` — summary string
- `skips_missing_price` — codes with no price (note these in output)

If `total_evaluated = 0` after calling the tool: output "No eligible skipped trades in the last 30 days (all < 5 days old, or file missing). Skipping review." and stop.

---

## Step 3 — Compute BUY Bucket Outcomes

For each bought stock from trade_history (action="buy", last 30 days):
```
return_since_buy_pct = (current_price - buy_price) / buy_price × 100
days_held = today - buy_date
```

Compute BUY bucket:
- count, mean return %, median return %, best performer, worst performer, hit rate

Group skip outcomes from `evaluate_skipped_trades.per_stock` by verdict tier into:
- **WAIT bucket** — verdict ∈ {WAIT, wait, 观望}
- **AVOID bucket** — verdict ∈ {AVOID, rejected, 排除}
- Other verdict tiers as their own buckets (use `by_verdict` keys)

Use `by_verdict[key].mean_return_pct` and `by_verdict[key].win_rate_pct` directly — do not recompute what the tool already aggregated.

---

## Step 4 — Calibration Verdict

Apply these calibration rules:

| Comparison | Interpretation |
|---|---|
| WAIT bucket mean ≈ BUY bucket mean | Gate is well-calibrated — WAIT stocks would have done about as well |
| WAIT bucket mean > BUY bucket mean by ≥ 3% | ⚠️ **Gate too restrictive** — WAIT criteria filtered out genuine winners. Review the reasons most often cited in WAIT verdicts |
| WAIT bucket mean < BUY bucket mean by ≥ 3% | ✓ Gate working — WAIT correctly identified weaker setups |
| AVOID bucket mean < 0 AND BUY bucket mean > 0 | ✓ AVOID rules working — correctly avoiding losers |
| AVOID bucket mean ≥ 0 AND positive | ⚠️ **Some AVOID rules may be too aggressive** — review which hard drops fired most often |

Identify the top 3 most common reasons for WAIT in this period (by string-matching the `reason` field). Same for AVOID.

---

## Step 5 — Output Summary

Generate the calibration summary in this format:

```markdown
# Skip Calibration — {YYYY-MM} ({first_date} to {last_date})

## Buckets

| Bucket | Count | Mean Return | Median | Hit Rate | Best | Worst |
|--------|-------|-------------|--------|----------|------|-------|
| BUY (actual) | N | +X.X% | +X.X% | X% | {code} +X% | {code} −X% |
| WAIT | N | +X.X% | +X.X% | X% | {code} +X% | {code} −X% |
| AVOID | N | −X.X% | −X.X% | X% | {code} +X% | {code} −X% |

## Calibration Verdict

**Gate quality**: WELL_CALIBRATED / TOO_RESTRICTIVE / TOO_PERMISSIVE

{2-3 sentence assessment based on Step 4 rules}

## Top WAIT Reasons (this period)

1. "{reason 1}" — N occurrences. Outcome: avg return +X% (vs BUY bucket mean of +Y%)
2. "{reason 2}" — N occurrences. Outcome: avg return +X%
3. "{reason 3}" — N occurrences. Outcome: avg return +X%

{If any WAIT reason consistently produced winners — flag for rule review}

## Top AVOID Reasons (this period)

1. "{reason 1}" — N occurrences. Outcome: avg return −X%
2. "{reason 2}" — N occurrences. Outcome: avg return −X%
3. "{reason 3}" — N occurrences. Outcome: avg return −X%

## Notable Misses

{For up to 3 stocks where WAIT/AVOID return > +15%, list code, name, original reason, and current return — these are stocks the gate should have caught}

## Notable Saves

{For up to 3 stocks where AVOID return < −10%, list code, name, original reason, and current return — these are wins the gate produced}

## Recommendations for Next Week

{1-3 bullet points based on the verdict — e.g. "Loosen valuation cap from 60x to 80x for tech sector — 4 of 6 WAIT stocks with pe_stretched flag returned >+10%"}
```

---

## Step 6 — Persist to Memory

Save the summary as a memory file so it gets indexed and surfaces in future sessions:

```
write_file(
  path=".finclaw/memory/skip-calibration-{YYYY-MM}.md",
  content="{full Step 5 output}"
)

memory_update(operation="add", content="Skip calibration {YYYY-MM}: {one-sentence headline verdict}. See skip-calibration-{YYYY-MM}.md for details.")
```

Then write per-verdict-tier calibration lessons for future research-desk sessions to query. For each verdict tier with `low_confidence = false` from `by_verdict`:

```
memory_update(
  operation="add",
  content="[calibration][{verdict_tier}] {YYYY-MM}: mean_return={mean_return_pct}% win_rate={win_rate_pct}% count={count} gate_quality={gate_quality}. {One sentence: e.g. 'Cautiously bearish skips gained +8% on average — possible over-filtering in this period.'}"
)
```

These entries surface in `memory_search` when future research-desk or debate sessions query "calibration Cautiously bearish" — no separate API needed.

---

## Step 7 — Send Feishu Summary

```
send_feishu(
  type="post",
  title="📈 周复盘 错失分析 {YYYY-MM-DD}",
  content="
30天回顾
• 实际买入: {N}只 平均 {±X}% (命中率 {X}%)
• 观望(WAIT): {N}只 平均 {±X}% (命中率 {X}%)
• 排除(AVOID): {N}只 平均 {±X}% (命中率 {X}%)

判断: {WELL_CALIBRATED|TOO_RESTRICTIVE|TOO_PERMISSIVE}
{1-2 sentence verdict}

{If notable misses}: 错失关注: {top 1-2 names}
{If notable saves}: 成功避免: {top 1-2 names}

详细复盘已保存至 memory.
"
)
```

---

## Notes

- This skill runs Sunday evenings via the gateway scheduler. The weekday scheduler skips weekends, so we add a separate Sunday slot.
- 30-day window is intentional: shorter is too noisy, longer dilutes the signal of recent rule changes.
- Returns are not annualized — they are raw 30-day or shorter returns. The point is relative comparison across buckets, not absolute return measurement.
- Stocks can appear in both WAIT and BUY buckets if they were skipped one week and bought the next. That is fine — each event is a separate calibration point.
