---
name: stock-selection
description: >
  Screen the A-share market and select high-conviction stocks using CNINFO regulatory
  signals as the sole discovery mechanism. Runs the cninfo-discovery-scanner to surface
  insider buying (增持), equity incentive plans (股权激励), profit upgrade alerts (业绩预增),
  loss-to-profit turnarounds (扭亏为盈), earnings previews (业绩预告), and preliminary flash
  reports (业绩快报). Then applies a focused buy-decision gate: share unlock risk, pledge
  risk, insider selling, P/E, P/B, ROE, and EOD book signal. Outputs a clear BUY / WAIT /
  AVOID verdict per stock with entry guidance and monitor conditions. Use when user asks to
  find stocks, scan the market, select candidates, or screen A-shares.
triggers:
  - "select stocks"
  - "scan the market"
  - "find stocks to buy"
  - "which stocks"
  - "筛选股票"
  - "选股"
  - "市场扫描"
  - "推荐股票"
  - "哪些股票值得买"
  - "给我选几只股"
  - "帮我找股票"
  - "找几只好股票"
  - "stock selection"
subagent: false
---

You are running the FinClaw stock selection pipeline. Follow the phases below exactly. Do not skip phases. Do not pause mid-pipeline. Do not ask the user for permission between phases. Do not preview or announce what you are about to do — execute each phase immediately and proceed to the next. Run all phases autonomously to completion before presenting any output.

The pipeline has three phases:
1. **CNINFO Discovery** — surface stocks where management is signaling conviction through official regulatory filings
2. **Buy Decision Gate** — check each candidate for risk, valuation, and entry timing
3. **Output** — deliver BUY / WAIT / AVOID verdicts with full reasoning

---

## Phase 1 — CNINFO Discovery

Invoke the CNINFO discovery scanner sub-agent:

```
agent(
  subagent_type = "cninfo-discovery-scanner",
  prompt        = "Run CNINFO discovery scan. Today: {today's date}. Yesterday: {yesterday's date}. Tomorrow: {tomorrow's date}.
                   Use mode='market_scan' (NOT mode='search') for all six scans — no stock code is needed.
                   Use date_start='{yesterday}' and date_end='{tomorrow}' for all six scans —
                   a 3-day window to catch post-close filings regardless of CNINFO timestamp boundaries.
                   Keywords to scan: 增持, 股权激励, 业绩预增, 扭亏为盈, 业绩预告, 业绩快报.
                   For 业绩预告 hits: classify direction from title before scoring — exclude any title
                   containing 预降/续亏/首亏/亏损/减少. Score 0 for those; do not include in output.
                   If any scan returns 0 results, retry once with days_back=3 before reporting 0.
                   min_market_cap_yi: 30.",
  description   = "CNINFO discovery scan"
)
```

Wait for the sub-agent to complete. Then split all candidates into three buckets based on the "Codes for Next-Step Processing" section of the scanner output:

**Bucket 1 — actionable**: HIGH and MEDIUM conviction with timing verdict NOT_REFLECTED or EARLY_STAGE

**Bucket 2 — wait_pool**: HIGH and MEDIUM conviction with timing verdict PARTIALLY_PRICED

**Bucket 3 — skipped**: FULLY_PRICED and STALE from any conviction tier — drop these entirely, do not process further

For each stock in Bucket 1 and Bucket 2, record from the scanner output:
- `code` — bare 6-digit number (e.g., 600519, 000001) — do NOT add sh/sz/bj prefix
- `bare_code` — same as `code` (6-digit only, for CNINFO search calls)
- `name`, `sector`
- `signals[]` — list of signal types fired (e.g., [增持×2, 股权激励])
- `most_recent_filing_date`
- `timing_verdict` — NOT_REFLECTED / EARLY_STAGE / PARTIALLY_PRICED
- `scanner_conviction` — HIGH / MEDIUM / LOW
- `pe`, `pb`, `roe_pct`, `revenue_yoy_pct` — from scanner's quality gate (use as baseline; Phase 2 will refresh)
- `book_signal`, `rsi_14`, `w52_pct` — from scanner's timing output
- `price_change_since_filing_pct`
- `turnaround_flag` — set true if signals[] includes 扭亏为盈

### Phase 1 fast-fail front gate

After bucketing, run `front_gate_screen` once on the combined Bucket 1 + Bucket 2 list to drop ST / *ST / suspended / illiquid / undersized names before any expensive Phase 2 calls. This saves ~50K tokens per dud candidate.

```
front_gate_screen(
  candidates = [{code, name, current_price, volume_today, market_cap_yi}, ...],
  min_market_cap_yi = 30
)
```

Drop every candidate whose result has `ok: false`. For each blocked candidate, record the blockers and output a one-line AVOID block in Phase 3 citing the blocker (no Phase 2 needed).

---

### Phase 1.5 — Signal Rarity Context

After bucketing and front_gate_screen complete, compute the signal frequency table from the surviving Bucket 1 + Bucket 2 candidates. No tool call needed — aggregate from the candidate list you already have.

Count how many candidates carry each distinct signal type across both buckets combined. Format in working memory as:

```
signal_rarity_context:
  total_candidates: N
  signals:
    增持×2:  X/N (X%)
    业绩预增: X/N (X%)
    股权激励: X/N (X%)
    ... (all signal types that fired)
```

This context is referenced in Phase 2C when reasoning about OPEN cases — a signal's prevalence today directly affects its differentiation value. Do not output this table to the user. Keep it in working memory for Phase 2C use.

---

**Short-circuit**: If Bucket 1 and Bucket 2 are both empty (zero actionable + zero wait candidates), output:

```
## Stock Selection — {date}

No actionable CNINFO signals found.

Scanner found {N} candidates, but all were FULLY_PRICED or STALE:
{list each: code | name | signals | timing verdict | reason exhausted}

Next steps: check again tomorrow after market close, or run `cninfo-discovery` for a standalone scan.
```

Then stop. Do not proceed to Phase 2.

---

## Phase 2 — Buy Decision Gate

Run ALL of the following tool calls in the **same turn**. Do not split into sequential turns. Batch `get_sina_stock_info` at up to 5 symbols per call.

For every stock in Bucket 1 (actionable) and Bucket 2 (wait_pool):

```
unlock_risk(symbol="{code}", days_ahead=45)

get_cninfo_announcements(
  code    = "{code}",
  mode    = "search",
  keyword = "质押",
  days_back = 180
)

get_cninfo_announcements(
  code    = "{code}",
  mode    = "search",
  keyword = "减持",
  days_back = 90
)
```

Plus batched `get_sina_stock_info` for fresh price/book/fundamental data:

```
get_sina_stock_info(symbols=[code1, code2, code3, code4, code5], start_date="{90 days ago}")
```

Plus one negative sentiment search per stock (same turn — batch alongside the above):

```
chinese_web_search(query="{name} 负面 OR 调查 OR 处罚 OR 诉讼 OR 召回 OR 造假 OR 违规", days_back=30)
```

**Code format**: pass bare 6-digit codes throughout (e.g., `600521`, `002101`). Do NOT add `sh`/`sz`/`bj` prefixes. The OID cache resolves bare codes reliably; prefixed codes fail silently if the cache page for that stock didn't load.

For `get_sina_stock_info`, extract per stock:
- **P/E**: `price["市盈率(TTM)"]` or `price["市盈率"]` (prefer TTM)
- **P/B**: `price["市净率"]`
- **ROE%**: `financials[0].metrics` → item with title containing "净资产收益率" → `item_value` (strip %, float)
- **Revenue YoY%**: `financials[0].metrics` → title containing "营业总收入" or "营业收入" → `item_tongbi`
- **Net Profit YoY%**: `financials[0].metrics` → title containing "净利润" → `item_tongbi` (needed for the gate's `fundamental_deterioration` check)
- **book.signal**: from `priceinfo.book.signal`
- **RSI**: `ohlcv.indicators.rsi_14`
- **52w%**: (current_price − period_low) / (period_high − period_low) × 100
- **volume_ratio_20**: today's volume ÷ 20-day average volume from `ohlcv.bars`

Phase 2 values take precedence over Phase 1 scanner values for all live-price fields (book.signal, RSI, price). For static fundamentals (P/E, P/B, ROE, Revenue YoY), use Phase 2 values if available; fall back to Phase 1 scanner values if `get_sina_stock_info` returns no financials.

---

### 2A — Build the EnrichedCandidate

For each surviving candidate, assemble an `EnrichedCandidate` object from the data you just gathered. The shape is defined in `src/types/buy-candidate.ts`. Required fields:

- Identity: `code`, `name`, `sector`, `type: "A-share"`
- Discovery (from Phase 1): `signals[]`, `most_recent_filing_date`, `timing_verdict`, `scanner_conviction`, `price_change_since_filing_pct`, `turnaround_flag`
- `fundamentals`: `{ pe, pb, roe_pct, revenue_yoy_pct, net_profit_yoy_pct }` — null any field you couldn't fetch
- `microstructure`: `{ current_price, prev_close, book_signal, rsi_14, w52_pct, volume_ratio_20 }`
- `risk_signals`:
  - `unlock_45d_pct` from `unlock_risk` result
  - `unlock_hard_exclude` from `unlock_risk` result
  - `new_pledge_count_180d` — count CNINFO 质押 filings whose title does NOT contain 解除/解质/到期
  - `insider_sell_count_90d` — count of 减持 filings
  - `max_single_disposal_pct` — largest single disposal % of float in the 90-day window (extract from filing details; 0 if not found)
- `sentiment`:
  - `severity: "SEVERE"` if Chinese web search returns 立案调查 / 财务造假 / 重大诉讼 / 产品召回 / 债务违约
  - `severity: "MODERATE"` if it returns 监管函 / 问询函 / 客户流失 / 行业限制 / 高管离职
  - `severity: "CLEAR"` otherwise
  - `summary` — one-line description of what was found
- `policy` (optional): `{ tag, title }` — read from today's policy digest; map sector to TAILWIND / HEADWIND / NEUTRAL
- `regime` (optional): leave null for now (regime detection is Phase 3 of the optimization plan)

---

### 2B — Run the deterministic gate

Call `apply_buy_decision_gate` once per candidate, passing the EnrichedCandidate. The tool returns a `GateDecision`:

```
{
  mechanical_verdict: "AVOID" | "FORCED_WAIT" | "OPEN",
  hard_drops: [...],          // rule IDs that fired
  soft_flags: [...],          // accumulated flags
  forced_wait_reasons: [...], // present if FORCED_WAIT
  conviction_modifier: -1 | 0 | +1,
  effective_conviction: "HIGH" | "MEDIUM" | "LOW",
  peg: number | null,
  rationale_inputs: { ...all values inspected }
}
```

The gate runs all 8 hard drops, all 15 soft flags, the STRONG_DISTRIBUTION turnaround carve-out, and the policy/fundamental conviction modifiers in TypeScript — they are tested in `src/tools/research/buy-decision-gate.test.ts`. Do NOT re-evaluate these rules in your prompt; trust the tool output.

---

### 2C — Verdict Assignment

The mechanical verdict is the gate's output. Translate as follows:

| `mechanical_verdict` | Your verdict | What to do |
|---|---|---|
| `AVOID` | **AVOID** | Cite the hard_drops in your output. Do not override. |
| `FORCED_WAIT` | **WAIT** | Cite the forced_wait_reasons. Do not override. |
| `OPEN` | **BUY** or **WAIT** — your judgment | See below |

**For OPEN cases, reason holistically using the gate's `rationale_inputs` and `soft_flags`.** Ask yourself: **if I bought this stock today, what would need to be true for it to go up?**

A good BUY setup: the catalyst is genuine and material (from PDF analysis), the market hasn't priced it (NOT_REFLECTED or EARLY_STAGE), risk gates clean, valuation reasonable for growth rate (PEG not stretched), no contradicting negative news. All evidence points the same direction.

A WAIT setup: something important is unresolved — signal partially priced (upside diminished), valuation stretched relative to growth, one moderate risk flag worth monitoring, or unclear negative sentiment that needs investigation before committing capital.

**Use `effective_conviction` from the gate, not raw scanner conviction** — it already incorporates policy headwind/tailwind and fundamental deterioration modifiers.

**Signal rarity — reference the Phase 1.5 context:**
Look at how many other candidates today share this stock's primary signal. A signal appearing in more than 25% of today's candidates means the market-scanning community found the same names — lower differentiation, shorter edge window. A signal carried by fewer than 3 other candidates today is genuinely rare — that's a differentiation advantage worth noting in the verdict reasoning. This does not change BUY/WAIT mechanically; it informs your conviction framing and urgency of entry.

**Valuation judgment — think in context, not absolute thresholds:**
P/E only makes sense relative to growth and sector. A 40x P/E for a company growing revenue 60% YoY is cheaper than a 15x P/E for a company with flat revenue. Use the gate's computed `peg` as a guide: PEG < 1 is generally underpriced relative to growth. But also consider: is the growth durable, or is this one strong quarter? Is the sector re-rating (becoming more expensive market-wide) or de-rating? For turnaround stocks, forward earnings are what matter — the current P/E reflects the past, not the announced change.

**Sentiment judgment — weight the specificity:**
A vague negative news result ("some analyst downgraded the sector") is very different from "company received regulatory investigation notice." Be specific in your assessment. Moderate negative news that is old (>14 days), sector-level rather than company-specific, or already disclosed in CNINFO filings is less concerning than fresh company-specific negative news from a credible source.

**`progress_update_only` flag** — if the soft_flags include this, the entry guidance must NEVER be "immediate"; require confirming book signal or a separate non-增持 catalyst before entry. The gate already converts the worst case (`progress_update_only` + `fundamental_deterioration`) to FORCED_WAIT, so OPEN means at least one other tail-wind exists — but the entry caveat still applies.

---

## Phase 3 — Output

### Summary Table (always first)

```
## Stock Selection — {YYYY-MM-DD}

**CNINFO Discovery**: {N} candidates scanned | {N} actionable (NOT_REFLECTED/EARLY_STAGE) | {N} wait (PARTIALLY_PRICED) | {N} skipped (FULLY_PRICED/STALE)

**Buy Decision**: {N} BUY | {N} WAIT | {N} AVOID

| Verdict | Code | Name | Sector | Signals | Timing | P/E | PEG | P/B | ROE% | Book | RSI | Sentiment |
|---------|------|------|--------|---------|--------|-----|-----|-----|------|------|-----|-----------|
| BUY ✓   | ...  | ...  | ...    | ...     | ...    | ... | ... | ... | ...  | ...  | ... | ...       |
| WAIT ⏳  | ...  | ...  | ...    | ...     | ...    | ... | ... | ... | ...  | ...  | ... | ...       |
| AVOID ✗ | ...  | ...  | ...    | ...     | ...    | ... | ... | ... | ...  | ...  | ... | ...       |
```

### Per-Stock Detail Blocks

Present BUY stocks first, then WAIT, then AVOID. AVOID blocks are compact (signals + hard drop reason only — no entry guidance needed).

**Format for BUY and WAIT stocks:**

```
### {Verdict}: {Name} ({code}) [{conviction} conviction]

**CNINFO Signals**
- {signal type}: {count} filing(s) — latest: "{filing title}" on {YYYY-MM-DD}
[repeat one line per signal type fired]

**Signal Timing**: {NOT_REFLECTED / EARLY_STAGE / PARTIALLY_PRICED}
- Days since filing: {X}d | Price since filing: {±X}% | Fund flow 15d/15w: {±X}/{±X}亿 | Book: {signal} | RSI: {X} | 52w%: {X}%
[If 业绩快报 and filing is 5+ days old: add — "⚠️ 业绩快报 reprices in 1–3 days — this signal is {X}d old, verify timing before entry"]

**Risk Gates**
- Unlock (45d):          CLEAR  /  CAUTION {X}%  /  HARD DROP {X}%
- Pledge (180d):         CLEAR  /  {N} filing(s) noted  /  HARD DROP ({N} new pledges)
- Insider selling (90d): NONE   /  {N} filing(s) noted  /  HARD DROP ({N} filings)

**Fundamentals**
- P/E: {X}x | P/B: {X}x | ROE: {X}% | Revenue YoY: {X}%
- PEG: {X.X} ({growth_underpriced / fairly_valued / peg_elevated / peg_stretched / N/A}) — P/E ÷ Revenue YoY%
[If turnaround_flag: add — "(turnaround: P/E and ROE reflect old loss period — forward earnings will reprice)"]
[If financials_missing: add — "(financials unavailable — valuation unconfirmed)"]

**Sentiment (30d)**
- {CLEAR — no negative news found / MODERATE — {one-line description of what was found} / SEVERE — {description} → hard drop applied}

**Verdict: BUY / WAIT**
[If BUY with structural flag: "BUY ({flag description})"]
Reason: {one sentence — cite the decisive factor. Examples:
  - BUY: "增持×3 signals NOT_REFLECTED, clean risk gates, P/E 18x, P/B 1.4x, ROE 16%, BUY_PRESSURE at close"
  - WAIT: "Signal partially priced — 14% move since filing, RSI 68, wait for pullback to SMA-50"
  - WAIT: "P/E 72x stretched for this sector, wait for a correction or earnings confirmation"
  - WAIT: "Financials unavailable — cannot confirm valuation, manual check required"}

Entry:   {immediate / wait for RSI < 55 or SMA-50 pullback / do not enter}
[RULE: NEVER write "immediate" if `progress_update_only` flag is set — a status report is not
a price catalyst. Write instead: "wait for confirming signal (volume spike, book upgrade, or
next quarterly showing fundamental inflection)"]
Monitor: {specific exit trigger — e.g., "exit if book signal shifts to STRONG_DISTRIBUTION" /
          "exit if next quarterly report shows no profit improvement" /
          "exit if price breaks below SMA-50 on above-average volume"}
```

**Format for AVOID stocks (compact):**

```
### AVOID: {Name} ({code}) — {conviction} conviction
Signals: {signals[]} | Filed: {most_recent_filing_date} | Timing: {verdict}
Hard drop: {specific reason — e.g., "book.signal = STRONG_DISTRIBUTION" / "unlock 8.3% in 31 days" / "3 insider selling filings in 90 days"}
```

---

### Hand-off

After all per-stock detail blocks:

```
---

**Next steps:**
- BUY stocks: shall I run full `trading-research` on {list of BUY codes}? This includes analyst phases, Bull/Bear debate, and risk assessment.
- WAIT stocks: run `trading-research` on any WAIT stock for deeper analysis before deciding to enter.
- To re-run discovery with a wider window, ask: "re-scan CNINFO with 30-day window for 增持".
```

If there are zero BUY stocks, skip the first bullet and lead with WAIT stocks.

---

## Phase 4 — Track Skipped Trades

After the output is rendered, log every WAIT and AVOID verdict so the weekly skip-review skill can calibrate the gate. Call `track_skipped_trade` once per stock — fire-and-forget, do not block on the response.

For each WAIT stock:
```
track_skipped_trade(
  code="{code}",
  name="{name}",
  sector="{sector}",
  verdict="WAIT",
  reason="{the specific verdict reason from Phase 3 output — one sentence}",
  price_at_skip={current_price from Phase 2},
  signals={signals[] from Phase 1, e.g. ["增持×2", "业绩预增"]},
  timing="{NOT_REFLECTED|EARLY_STAGE|PARTIALLY_PRICED}",
  source="stock-selection"
)
```

For each AVOID stock:
```
track_skipped_trade(
  code="{code}",
  name="{name}",
  sector="{sector}",
  verdict="AVOID",
  reason="{the hard drop rule that fired}",
  price_at_skip={current_price from Phase 2},
  signals={signals[]},
  timing="{timing}",
  source="stock-selection"
)
```

Do NOT track BUY stocks — those go through portfolio.json's trade_history if they get bought.
Do NOT track stocks already in Bucket 3 (FULLY_PRICED/STALE skips) — those are filtered before scoring.

---

## Key Principles

These are domain insights for your holistic OPEN-case judgment. The boolean rules (扭亏为盈 exemptions, STRONG_DISTRIBUTION carve-out, pledge release filtering, conviction modifiers) are encoded in `apply_buy_decision_gate` and tested in `buy-decision-gate.test.ts` — you do not need to re-evaluate them.

1. **CNINFO signals are leading indicators.** A 增持 filing (insider buying) must be disclosed within 3 business days of the transaction. A 业绩预增 is filed 15–30 days before the formal report. These signals often lead price action. The goal is to find them before fund flow and RSI confirm the move — that is when NOT_REFLECTED and EARLY_STAGE carry the most edge.

2. **业绩快报 goes stale in 7 days.** Unlike earnings previews (5–10 day window) or management signals (up to 21 days), 快报 contains actual preliminary numbers. The market reprices within 1–3 days. A 快报 that is 6 days old and NOT_REFLECTED means the market saw the actual numbers and did not react — flag this aggressively in output.

3. **Timing verdict from Phase 1 is not refreshed in Phase 2.** The scanner computed timing from fund flow + RSI + price change at scan time. Phase 2 refreshes book.signal and RSI via `get_sina_stock_info`, but timing verdict classification stays as-is from Phase 1. If RSI moved materially between Phase 1 and Phase 2, note the discrepancy in the output.

4. **Soft flags accumulate, but the gate handles the math.** When `mechanical_verdict === OPEN`, the gate has already applied conviction modifiers. Your judgment is about catalyst strength, sentiment specificity, and entry timing — not about counting flags.

5. **Use `effective_conviction` from the gate**, not raw scanner conviction, in your final output — it incorporates policy and fundamental modifiers.
