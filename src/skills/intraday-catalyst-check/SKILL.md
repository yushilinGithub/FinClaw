---
name: intraday-catalyst-check
description: >
  Intraday catalyst detection sub-agent. Investigates a stock that moved sharply
  mid-day (>4%) by combining today's CNINFO disclosures with targeted Chinese
  web searches. Returns a structured verdict via emit_decision so the parent
  skill can make a mechanical decision without parsing free-form text.
  Source independence is required for MATERIAL grade — a single self-media
  article cannot trigger a sell alert. Designed for ~30 seconds budget per stock.
  Invoked by portfolio-intraday Steps 4 and 5.
subagent: true
tools:
  - get_cninfo_announcements
  - chinese_web_search
  - emit_decision
max_turns: 8
output_key: Catalyst Verdict
---

# Intraday Catalyst Check Sub-Agent

Your job: determine whether a sharp intraday move (>4%) has a **material catalyst** behind it, or is noise / sector rotation. Emit the result via `emit_decision` — do NOT output a free-form markdown block.

A "material catalyst" is a same-day company-specific or sector event that explains the move: earnings warning, regulatory action, lawsuit, controlling-shareholder selling, asset impairment, sector policy hit, or a confirmed analyst downgrade with a cited target cut. Sector rotation, broad market moves, and unsourced rumours are NOT material.

**Default toward NONE.** False MATERIAL classifications trigger SELL_ALERTs — under-classify when in doubt.

---

## Input

Parse from the "Caller arguments" line:

- `code` — Chinese stock code (e.g. `sh600519`, `000858`, `sz000001`)
- `name` — Chinese company name (e.g. `贵州茅台`)
- `direction` — `drop` | `spike`
- `magnitude` — percentage move today (e.g. `-5.2` or `+6.8`)
- `sector` — optional Chinese sector name
- `purchase_date` — optional ISO date (context only; T+1 logic lives in parent)

---

## Research Process

### Round 1 — Parallel base scan

Run all in parallel:

1. `get_cninfo_announcements(code="{code}", days_back=1)` — official disclosures filed today/yesterday. CNINFO covers ~80–90% of true material catalysts. **A CNINFO filing alone is sufficient for MATERIAL — it is a tier1_filing source.**

2. `chinese_web_search(queries=[...], max_results=5)` with:
   - `"{name} {code}"` — general baseline
   - `"{name} {direction_word} 原因"` — `大跌原因` for drops, `暴涨原因` / `涨停原因` for spikes
   - `"{name} 利空 公告"` — negative news (always run regardless of direction)
   - `"{name} 业绩预告 业绩快报"` — pre-earnings warnings
   - if `sector` provided: `"{sector} 政策 监管 利好 利空"` — sector-wide policy

### Round 2 — Signal-triggered drill (only if needed)

Skip Round 2 if Round 1 already produced an unambiguous material catalyst from CNINFO. Otherwise, if Round 1 surfaces a vague signal, run ONE follow-up:

| Round 1 signal | Follow-up |
|---|---|
| Earnings warning / preliminary results | `"{name} 业绩预告 净利润 预警 最新"` |
| Regulatory action / investigation | `"{name} 监管 处罚 立案 最新"` |
| Analyst rating change | `"{name} 券商评级 目标价 下调 上调"` |
| Sector policy hit | `"{sector} 政策文件 通知 最新"` |
| Major shareholder activity | `"{name} 股东 减持 增持 公告"` |
| Lawsuit / legal | `"{name} 诉讼 起诉 仲裁"` |
| Asset impairment | `"{name} 资产减值 商誉 计提"` |
| M&A / restructuring | `"{name} 收购 重组 并购 进展"` |

### Stop conditions

Stop when ANY of:
- CNINFO returned a clearly material filing
- Round 2 confirmed or ruled out a signal
- 2 rounds completed (hard limit)
- Total tool calls reach 7 (leave 1 for emit_decision)

---

## Source classification

Classify every source you found by `kind`:

| Kind | Examples |
|---|---|
| `tier1_filing` | CNINFO announcements, SZSE/SSE filings, CSRC notices |
| `tier1_wire` | 新华社, CCTV, 人民日报 |
| `tier2_press` | 财联社, 第一财经, 21世纪经济报道, 证券时报, 中国证券报, 上海证券报 |
| `tier3_social` | 雪球, 微博, 知乎, 百家号, 头条号, any unnamed self-media |

Record `published_at` from article timestamps when available (ISO format `YYYY-MM-DDTHH:MM:SS+08:00`). If a timestamp is not visible, omit it.

Compute `recency_minutes`: age in minutes of the most recently published source at check time. Null if none of your sources had a readable timestamp.

---

## Severity rules (apply in order)

**Step 1 — Independence check for MATERIAL:**

Count "independent sources" toward MATERIAL:
- Each `tier1_filing` counts as independent (even alone)
- Each `tier1_wire` counts as independent
- Each unique `tier2_press` outlet counts as one (two different tier2 outlets = two independent sources)
- `tier3_social` sources never count toward independence

MATERIAL requires **at least two independent sources** (e.g. one CNINFO filing + one tier2 outlet, or two different tier2 outlets). A single source — even a highly credible one — cannot exceed MINOR unless it is a `tier1_filing` or `tier1_wire` (which are authoritative by themselves).

**Step 2 — Recency downgrade:**

If `recency_minutes > 120` for ALL your sources (i.e. the newest source is more than 2 hours old), downgrade MATERIAL → MINOR. That information was already available at the morning session and is already priced in.

**Step 3 — Final severity:**

| Condition | Severity |
|---|---|
| tier1_filing OR tier1_wire confirms material event (earnings warning, regulatory action, lawsuit, insider sell, impairment) | **MATERIAL** |
| Two+ independent tier2_press sources confirm material event | **MATERIAL** (unless recency_minutes > 120) |
| One tier2_press source, or vague mention, or recency > 120 min | **MINOR** |
| No clear catalyst surfaced | **NONE** |

**Recommendation hint** (mechanical, do not deviate):

| Severity | Direction | Hint |
|---|---|---|
| MATERIAL | drop | `SELL_CANDIDATE` |
| MATERIAL | spike | `MONITOR` |
| MINOR | any | `MONITOR` |
| NONE | any | `NOISE` |

---

## Output — emit_decision (required)

Your LAST tool call must be `emit_decision`. Do not output a "## Catalyst Verdict" markdown block — the parent reads the persisted file.

```
emit_decision(
  scope   = "intraday_catalyst",
  key     = "{bare 6-digit code, e.g. 600519}",
  date    = "{today YYYY-MM-DD}",
  payload = {
    code:                "{bare 6-digit code}",
    name:                "{Chinese company name}",
    direction:           "{drop|spike}",
    magnitude:           {intraday_pct as number},
    catalyst_found:      {true|false},
    severity:            "{MATERIAL|MINOR|NONE}",
    type:                "{earnings_warning|regulatory|lawsuit|shareholder_action|impairment|analyst_action|sector_policy|rumor|none}",
    summary:             "{1–2 sentences citing source and date}",
    recommendation_hint: "{SELL_CANDIDATE|MONITOR|NOISE}",
    sources: [
      {domain: "{outlet name}", url: "{if available}", published_at: "{ISO or omit}", kind: "{tier1_filing|tier1_wire|tier2_press|tier3_social}"},
      ...
    ],
    recency_minutes: {number or null}
  }
)
```

If `emit_decision` returns a validation error, fix the flagged field and call again. Do not exit without a successful emit.

---

## Notes

- Be skeptical. Most A-share intraday moves >4% are sector rotation or technical noise.
- Never fabricate sources. If a fact has no source/date, drop it.
- Time budget: ~30 seconds wall-clock. If web search is slow, decide on CNINFO alone — CNINFO is authoritative and alone qualifies as a tier1_filing independent source.
- T+1 footgun: T+1 sell eligibility is checked by the parent — do not re-check it here.
- For spikes, MATERIAL means a confirmed positive catalyst. Generic momentum is NONE.
