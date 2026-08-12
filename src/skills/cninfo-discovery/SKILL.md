---
name: cninfo-discovery
description: >
  Standalone CNINFO market-wide discovery scan. Surfaces stocks with active management
  conviction signals through official regulatory filings — insider buying (增持),
  equity incentive plans (股权激励), and profit upgrade pre-announcements (业绩预增).
  Returns a ranked candidate list with conviction scoring and next-step recommendations.
  Use when user asks: "找内部人增持的股票", "哪些公司宣布了股权激励", "最近有哪些业绩预增",
  "find stocks where insiders are buying", "CNINFO discovery", "管理层增持".
triggers:
  - "找内部人增持"
  - "管理层增持"
  - "哪些公司宣布了股权激励"
  - "股权激励筛选"
  - "业绩预增"
  - "扭亏为盈"
  - "CNINFO discovery"
  - "cninfo scan"
  - "regulatory signal scan"
  - "find insider buying"
  - "insiders buying stocks"
  - "内部人买入"
  - "监管披露选股"
subagent: false
---

You are running a CNINFO regulatory signal discovery scan. This finds stocks where management
is sending conviction signals through official regulatory filings — signals that often lead
price action and fund flow by days to weeks.

## Step 1 — Parse User Intent

Determine what the user wants:
- **All signals** (default): scan 增持 + 股权激励 + 业绩预增 simultaneously
- **Specific signal**: if user mentions only one type (e.g., "只看增持"), scan only that keyword
- **Time window**: default 14 days for 增持, 30 days for 股权激励/业绩预增. Adjust if user specifies.
- **Sector filter**: if user mentions a sector (e.g., "医药行业的增持"), note it for post-scan filtering

## Step 2 — Run Discovery Scan

Invoke the CNINFO discovery scanner agent:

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
  description   = "CNINFO regulatory signal discovery"
)
```

Wait for the scanner output. Extract:
- HIGH conviction candidates (score ≥ 7) with timing verdicts
- MEDIUM conviction candidates (score 4–6) with timing verdicts
- Signal breakdown per stock
- Codes split by timing: NOT_REFLECTED/EARLY_STAGE (actionable) vs PARTIALLY_PRICED/FULLY_PRICED/STALE (wait/skip)

## Step 3 — Sector Filter (if user specified)

If the user requested a specific sector, filter the candidate list:
- Keep only stocks whose sector (from screener output) matches the user's sector
- If no screener sector data available, note "sector filter could not be applied — screener data missing"

## Step 4 — Present Results

Present the discovery scan output directly. Then ask:

**"Would you like me to run full catalyst analysis on any of these stocks?"**
- If yes for HIGH conviction: spawn `catalyst-checker` (P/E ≥ 25x) or `value-catalyst-checker` (P/E < 25x)
- If yes for all: offer to run `stock-selection` pipeline with these as pre-seeded Track C candidates

## Output Format

Present the scanner's output as-is, then append:

```
---

**What these signals mean:**
- **增持 (Insider buying)**: Directors, supervisors, or major shareholders filing to BUY their own company's shares. This is management putting their own money where their mouth is. Required disclosure within 3 days of transaction under CSRC rules.
- **股权激励 (Equity incentive plan)**: Company announcing stock option or restricted share grants to key employees. Vesting conditions typically include profit targets — these are the company's own forward earnings guidance, disclosed before analysts publish estimates.
- **业绩预增 (Profit upgrade alert)**: Pre-announcement that upcoming earnings will exceed prior year by a material margin. Filed 15–30 days before the official quarterly/annual report. One of the most time-sensitive signals — market often reprices within 5–10 trading days.
- **扭亏为盈 (Loss-to-profit turnaround)**: Pre-announcement that a previously loss-making company will report a profit. The strongest earnings catalyst — a company cannot file this without confirmed accounting data. Represents a fundamental regime change. The prior-period ROE will look negative until the new results are formally reported.
- **业绩预告 (Broad earnings preview)**: The parent category covering all earnings direction forecasts. Unlike 业绩预增 (always positive), this covers positive, negative, and flat outcomes. Only positive-direction 预告 (title contains 增长/略增/扭亏) are included. Negative-direction titles (预降/续亏/首亏) are automatically excluded.
- **业绩快报 (Preliminary earnings flash report)**: Contains actual preliminary results — real numbers, not estimates. Filed shortly before the formal quarterly/annual report. The market reprices within 1–3 days (versus 5–10 days for preview filings). Fastest-moving signal in the scanner; goes stale within 7 days if the market doesn't respond.

**Next steps:**
- Run `trading-research` on a specific stock for full analyst phase + debate + risk assessment
- Run `stock-selection` to incorporate these Track C signals into a full market scan
- Filter by sector: tell me a sector and I'll re-scan for signals within it
```
