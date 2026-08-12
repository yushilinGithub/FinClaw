# FinClaw — Coherence & Verdict-Pipeline Refactor

**Author**: Agent design review
**Scope**: Research-desk + portfolio-management spine
**Status**: COMPLETE — all 7 items implemented (2026-05-03)

---

## Executive Summary

FinClaw's bones are right: a daily clock with five timed phases, file-based handoffs between phases, an LLM/code split that lets the LLM reason about allocation while code enforces catastrophe caps, and asymmetric automation (sells auto, buys human-approved). The issues are coherence debt, not architecture errors:

- Two parallel orchestration paths (`manage-portfolio` and the timed pipeline) drift independently.
- Hard limits live in three places at once — `risk_limits` JSON, hardcoded TS constants, and SKILL.md narrative.
- The verdict-file pattern (LLM → tool → file → orchestrator reads) is the most reliable thing in the codebase but used in only one place; everywhere else, orchestrators regex-parse agent text.
- The 8 PM → 9 PM freshness contract silently degrades to a weaker analysis tier when stale.
- One sub-agent (`intraday-catalyst-check`) makes real-time sell-alert calls on a single source — the largest live-money risk.

This document is the reasoning behind seven proposed changes plus enough implementation detail that someone can pick up any one of them as a standalone PR.

---

## Part 1 — Observations

### 1.1 The session timeline (today)

| Time (CST) | Skill | Reads | Writes |
|---|---|---|---|
| 09:30–10:30 | `portfolio-morning` | `evening-plan.json`, broker reconcile | sells via xtquant; buys via `request_trade_approval` |
| 10:30–14:50 | `portfolio-intraday` | live prices, `evening-plan.json` watchlist | Feishu sell alerts; buy approval cards |
| 15:00–16:00 | `portfolio-eod` | closing prices | `daily_snapshots[]` in `portfolio.json`; lessons |
| 20:00 | `research-desk` | portfolio state, stock-selection output | `research-desk-{date}.json`, per-ticker verdict files |
| 21:00 | `portfolio-evening` | `research-desk-{date}.json`, market context | `evening-plan.json` |

The handoff files are the architecture — each phase is an isolated process that communicates only through `.finclaw/scratchpad/*.json`. Excellent for replayability and debugging.

### 1.2 The verdict-file pattern (used once, should be everywhere)

In `src/skills/research-desk/SKILL.md` Step 6:

> "For each candidate that ran trading-research-brief, read its persisted verdict from `.finclaw/scratchpad/verdicts/{ticker}-{today}.json` (the brief's `emit_verdict` tool writes it there). Do NOT parse free-form JSON from the agent's text output — the file is the schema-validated source of truth."

This is the right pattern. The sub-agent calls a tool with a strict schema, the tool writes a validated JSON file, the orchestrator reads the file. Schema mismatches surface at the tool call, not three layers deep in regex.

Counter-example, in `agents/position-reviewer.md`:

> "If verdict is ADD, also output a JSON block at the very end of your response (after the markdown above)"

The orchestrator (`research-desk` Step 6) is then expected to parse this JSON block from free text. Brittle.

### 1.3 The code/LLM split for allocation

`research-desk` Step 6.5 has a textbook three-pass design:

1. `compute_allocation_facts` (code) — pure math: deployable cash, sector concentrations, open slots, per-candidate max shares
2. LLM reasoning — "you are the portfolio allocator, decide how to split"
3. `apply_allocation_floors` (code) — enforce 50% per-position cap, lot rounding, total-cash scaling

This is exactly the right shape for any LLM-in-the-loop allocation problem: facts are precomputed so the LLM can't get them wrong; floors are enforced after so the LLM's judgment can't violate them. The pattern is generalizable — any decision where there's a hard physical constraint (cash, capacity, lot size) plus a soft judgment problem (which candidate, what weight) should look like this.

### 1.4 Constraints expressed three different ways

`max_position_pct`:
- Defined in `RiskLimits` (`src/tools/portfolio/portfolio-state.ts:42-51`), default 35
- Enforced as `concentration_warnings` in `calc_portfolio_metrics` (`portfolio-metrics.ts:233-240`)
- Hardcoded as `CATASTROPHE_CAP_PCT = 0.50` in `allocation-floors.ts:21` — different number, no cross-reference
- Stated as "Never exceed 35% in any single position" in `portfolio-evening` Step 6
- Stated as "≤ 35% of total capital" in `agents/portfolio-manager.md`

When the LLM reads the SKILL.md, it sees 35%. When `apply_allocation_floors` runs, it enforces 50%. The discrepancy isn't a bug — it's intentional ("35% is target, 50% is catastrophe cap") — but it's invisible to anyone reading the code, and `risk_limits.max_position_pct` is the only knob the user thinks they're configuring.

### 1.5 Two construction paths

`manage-portfolio` Phase 4 invokes `portfolio-construct`, which has its own Steps 1–8 to size positions and produce a trade plan. `portfolio-evening` Steps 5–7 do the same work, with newer logic (ATR-aware stops, research-desk gate, drawdown circuit breaker integration).

Today the timed pipeline is the canonical path; `manage-portfolio` is a dead branch that nobody runs but everyone has to maintain. Worse, if you *do* invoke it, you get a different trade plan than the evening session would produce on the same inputs.

### 1.6 The 8 PM → 9 PM freshness contract

`portfolio-evening` Step 1 reads `research-desk-{today}.json` and decides whether to trust it:

> "If file exists AND date matches today AND generated_at is within 4 hours: research_desk is valid.
>  ELSE: run stock-selection inline. Note: '⚠ Research desk not available — running stock-selection inline. No bear case was constructed for these candidates.'"

The fallback degrades the analysis tier silently — you lose the Bull/Bear debate, the schema-validated verdict, and the allocation reasoning, replaced with raw stock-selection BUY tags. The `research_context.source = "stock_selection_only"` field is set in the JSON, but nothing downstream gates on it. By morning, the trade plan looks identical regardless of whether it came from a full research desk run or a 30-second inline screener.

### 1.7 The intraday weak link

`portfolio-intraday` is the only phase making real-time sell-alert calls. Its judgment sub-agent (`intraday-catalyst-check`) is capped at 8 tool calls and 2 rounds. A `MATERIAL` verdict triggers a Feishu sell alert with the user one tap from confirming.

Reading the skill, there's no explicit requirement for source independence — a single news hit is enough to grade as `MATERIAL`. In live A-share intraday, a single self-media article that turns out to be wrong would still move price 4–7% before being debunked. The asymmetry is wrong: the cost of a false-positive sell (round-trip cost + missing the recovery) is high and recurring; the cost of a false-negative (held through one bad day) is bounded by the stop. The current design over-trusts a thin signal.

---

## Part 2 — Design Principles

These three principles drive every plan item below.

### Principle 1: Single source of truth per constraint

If a number affects a decision, it lives in `risk_limits` and is read from there. SKILL.md narrative should never quote a number — it should say "per `risk_limits.max_position_pct`". Tools should never hardcode a constraint constant — they should read from the loaded portfolio.

Why: every constraint expressed in three places drifts within six months. The LLM reads narrative, code enforces literals, the user thinks they're configuring JSON. All three need to agree, but only one can be the source.

### Principle 2: One canonical orchestration spine

The timed pipeline (research-desk → evening → morning → intraday → eod) is the canonical decision flow. Any other entry point (`manage-portfolio`, ad-hoc skills) is a thin router into the spine, never a parallel implementation.

Why: bug-fix velocity scales with implementations, not skills. One spine = one place to fix a bug in T+1 logic, allocation, drawdown response.

### Principle 3: Persist structured decisions at every agent boundary

Every sub-agent that produces a decision emits it through a tool that schema-validates and writes a file. Orchestrators read files; they never regex-parse agent text. A user inspecting `.finclaw/scratchpad/decisions/` can replay or audit any decision the system has made.

Why: agent text output is unreliable in three ways — missing fields, hallucinated fields, format drift. Schema validation at the tool boundary catches all three at the point of failure rather than at the parsing layer four steps later. Persisted decisions also unlock cheap reflect-and-learn (compare today's decisions to outcomes without re-running the agent).

---

## Part 3 — The Plan

Seven items. Ordered by impact-to-effort. Each is sized to be one PR.

---

### Item 1 ✅ — Collapse `manage-portfolio` and `portfolio-construct` into the timed spine

**Problem**: Two construction paths exist. `manage-portfolio` calls `portfolio-construct` Steps 1–8; `portfolio-evening` does the same work in Steps 5–7 with newer logic. Bug fixes in one don't propagate to the other.

**Change**:

1. Rewrite `src/skills/manage-portfolio/SKILL.md` to be a thin router:
   - Detect time of day. If between 09:00–11:30, invoke `portfolio-morning`. If 13:00–15:30, invoke `portfolio-eod`. Otherwise invoke `research-desk` followed by `portfolio-evening` back-to-back.
   - No discovery, sizing, or trade-plan logic in this skill.
   - Triggers stay the same so existing user phrases keep working.

2. Delete `src/skills/portfolio-construct/SKILL.md`. Its logic has been superseded by `portfolio-evening` Steps 5–7. Search the codebase for any other `skill("portfolio-construct")` invocations — there are none beyond `manage-portfolio` Phase 4.

3. In `agents/portfolio-manager.md`, replace the "Phase Detection" table's time-based skill routing with a one-line "use `manage-portfolio` to enter the spine; the spine routes to the right phase".

**Acceptance**:
- `grep -r "portfolio-construct" src/` returns no matches.
- Running `manage-portfolio` at 21:30 produces the same `evening-plan.json` as running `portfolio-evening` directly.
- All existing `manage-portfolio` triggers in the user-phrase list still work.

**Risks**: The newer `portfolio-evening` requires a research-desk file or falls back to inline stock-selection. The old `manage-portfolio` had no such dependency. Mitigated by item #3 below — make the freshness contract explicit and the inline fallback explicit-confirm.

**Estimated size**: Small. Mostly deletion and SKILL.md rewrites. No code changes.

---

### Item 2 ✅ — Promote `risk_limits` to single constraint truth

**Problem**: Constraints live in `risk_limits` JSON, hardcoded TS constants, and SKILL.md narrative. They drift.

**Change**:

1. **Add two named limits** to `RiskLimits` in `src/tools/portfolio/portfolio-state.ts`:
   ```ts
   export interface RiskLimits {
     // ...existing fields...
     catastrophe_position_cap_pct?: number; // hard ceiling — single position cannot exceed (default 50)
     // max_position_pct stays as the soft target (default 35) — used for sizing & warnings
   }
   ```

2. **Replace hardcoded `CATASTROPHE_CAP_PCT`** in `src/tools/portfolio/allocation-floors.ts:21`:
   ```ts
   // remove: const CATASTROPHE_CAP_PCT = 0.50;
   // schema: add risk_limits.catastrophe_position_cap_pct as input
   const catastropheCapPct = (limits.catastrophe_position_cap_pct ?? 50) / 100;
   ```
   Update the schema to accept `risk_limits` from `portfolio` input (same shape as in `compute_allocation_facts`). Read it from there.

3. **Audit hardcoded numbers in skills**:
   ```bash
   grep -nE "(35%|50%|10%|15%|6 positions|max 6|≥ ?10)" src/skills/**/*.md agents/*.md
   ```
   For each hit, replace narrative numbers with "per `risk_limits.{field}`". Where a SKILL.md teaches the LLM how to reason about limits, have the SKILL.md instruct calling `compute_allocation_facts` (which already returns `risk_limits` in its output) instead of stating the number inline.

4. **Add a documented schema for `RiskLimits`**: comment block in `portfolio-state.ts` listing every field, its default, and which skill/tool uses it. This is the canonical reference; nothing else should restate the values.

**Acceptance**:
- `grep -nE "(0\.35|0\.50|0\.10|0\.15)" src/tools/portfolio/*.ts` returns only schema defaults, not enforcement constants.
- Setting `risk_limits.catastrophe_position_cap_pct = 40` in `portfolio.json` causes `apply_allocation_floors` to trim at 40% on the next run.
- A grep for "35%" in `src/skills/**/*.md` returns no narrative literals.

**Risks**: Some SKILL.md prompts instruct the LLM to perform mental arithmetic against a stated limit. Removing the number forces the LLM to call the tool first. Worth it — the tool result is cached in scratchpad anyway.

**Estimated size**: Medium. ~10 file edits, one schema change, one tool refactor.

---

### Item 3 ✅ — Tighten the research-desk → evening freshness contract

**Problem**: When research-desk hasn't run or is stale, evening silently falls back to inline `stock-selection`, losing the Bull/Bear debate and verdict gate. Downstream sees `research_context.source = "stock_selection_only"` but nothing acts on it.

**Change**:

1. **Tier the freshness handling** in `portfolio-evening` Step 1:

   | research_desk file | Action |
   |---|---|
   | exists, `generated_at` within 4h, today's date | Use it. Continue normally. |
   | exists, `generated_at` 4–8h old, today's date | Use it but flag `research_desk_stale = true`. Send a Feishu confirmation: "研报已过 {N} 小时，仍按此执行？回复'继续'确认。" Wait for response or timeout 5 minutes. |
   | exists, >8h old or wrong date, OR missing | Send a Feishu warning: "晚间研报缺失 — 跳过新建仓，仅处理持仓退出。" Set `new_buys = []`. Do not run inline stock-selection. |

2. **Persist the freshness state**: add `research_desk_freshness: "fresh" | "stale" | "missing"` to `evening-plan.json`. Morning reads this and refuses to execute buys when freshness is `missing` (but processes exits and trailing stops normally).

3. **Remove the inline stock-selection fallback** from `portfolio-evening` Step 5. The fallback was a feature to keep the spine running; it's actually a footgun because it produces buy orders without bear cases. Better to not buy than to buy on weak research.

4. **Add a phase-skip audit log**:
   ```
   audit_log(event="phase_degraded", phase="evening", reason="research_desk_missing", details={...})
   ```

**Acceptance**:
- Running `portfolio-evening` with no `research-desk-{date}.json` file produces an `evening-plan.json` with empty `buys[]` and a Feishu warning sent.
- `research_desk_freshness` field is present in every `evening-plan.json`.
- `portfolio-morning` reads the field and skips buy approvals when freshness is `missing`.

**Risks**: User runs evening manually without research-desk and gets fewer buy orders than expected. This is the correct behavior — adversarial research is a load-bearing input, not a nice-to-have.

**Estimated size**: Small-medium. SKILL.md changes + one audit_log call + one new field in the plan schema.

---

### Item 4 ✅ — Generalize the verdict-file pattern as `emit_decision`

**Problem**: Only `trading-research-brief` uses the persist-and-read pattern. Everywhere else, orchestrators parse text. `position-reviewer` produces a JSON block at the end of free-form output; `intraday-catalyst-check` returns structured fields embedded in markdown.

**Change**:

1. **Create the tool** `src/tools/decisions/emit-decision.ts`:
   ```ts
   emit_decision({
     scope: "research_brief" | "position_review" | "intraday_catalyst" | "allocation_proposal",
     key:   string,           // ticker or position code
     date:  string,            // YYYY-MM-DD
     payload: object           // schema-validated per scope
   })
   ```
   - Each scope has a Zod schema registered in `src/tools/decisions/schemas.ts`.
   - On call, validates payload against scope schema; on success writes to `.finclaw/scratchpad/decisions/{scope}/{key}-{date}.json`; on failure returns the validation error so the agent can retry.

2. **Migrate `emit_verdict` to call `emit_decision` under the hood** with `scope: "research_brief"`. Keep the old name as an alias for back-compat, deprecate over one release cycle.

3. **Add a position-review schema** with the existing fields (`verdict`, `catalyst_status`, `new_stop_suggestion`, `add_shares_suggestion`, etc.). Update `position-reviewer.md` to require `emit_decision` at end of run instead of "output a JSON block at the end of your response".

4. **Add an intraday-catalyst schema** (`severity`, `type`, `summary`, `recommendation_hint`, `sources[]`, `recency_minutes`). Update `intraday-catalyst-check` to emit through it.

5. **Add a generic reader helper** `read_decision(scope, key, date)` that orchestrators call instead of `read_file` + JSON parse. Returns `null` if missing, the schema-validated object if present.

6. **Add a list helper** `list_decisions(scope, date_range)` for `reflect_and_learn` — it can scan all today's decisions and compare to outcomes without re-running agents.

**Acceptance**:
- `position-reviewer` no longer requires text-block JSON parsing in `research-desk` Step 6.
- All four sub-agents that produce decisions emit through `emit_decision`.
- `.finclaw/scratchpad/decisions/{scope}/` directories accumulate per-scope verdict files daily.
- `reflect_and_learn` can be enhanced (later) to read decisions vs. outcomes — that's the unlock from this item.

**Risks**: Schema rigidity — if a future agent needs a field that's not in the schema, the tool call fails. Mitigated by versioned schemas (`research_brief.v1`, `research_brief.v2`) and tolerant fields (`extras: Record<string, unknown>`).

**Estimated size**: Medium. New tool, four schemas, four agent migrations, one orchestrator simplification.

---

### Item 5 ✅ — Strengthen `intraday-catalyst-check` source-independence

**Problem**: A single news source can grade a 4% drop as `MATERIAL`, triggering a Feishu sell alert. The cost of a false positive (round-trip ~0.13% + opportunity cost on recovery) is real and recurring; the cost of a false negative is bounded by the stop. The asymmetry is wrong.

**Change**:

1. **Two-source rule for MATERIAL**: in `agents/intraday-catalyst-check.md` (or wherever the sub-agent is defined), require two independent sources before grading `MATERIAL`. Independence rules:
   - Two different domains (xueqiao + sina is fine; two articles on xueqiao is not)
   - At least one of: official exchange filing (CNINFO), regulator (CSRC), or news wire (Xinhua, CCTV). Self-media alone never suffices for `MATERIAL`.
   - If only one independent source is found, max grade is `MINOR`.

2. **Recency gate**: add `catalyst_recency_minutes` to the schema (item #4 above). If all sources are >120 min old, downgrade `MATERIAL` to `MINOR` — that information is already in the morning's plan.

3. **Source manifest in output**: the verdict must list `sources: [{domain, url, published_at, kind}]`. The orchestrator can audit independence post-hoc and the lessons store can learn which source kinds are predictive.

4. **Feishu alert wording**: when posting a sell alert, include the source list so the user is making an informed decision: "信息来源: 财联社 14:32 + 公告(深交所) 14:21". One-source alerts shouldn't reach this wording because they can't grade `MATERIAL`.

5. **Add a calibration mode**: weekly, compare `MATERIAL` verdicts to next-day price moves. If >40% of `MATERIAL` drop verdicts saw the stock recover by next close, raise the bar (require three independent sources for one quarter, audit). Hooks into item #7.

**Acceptance**:
- Reviewing the last 30 days of intraday verdicts shows zero `MATERIAL` grades with `len(sources) < 2`.
- Sell alerts include the source manifest.
- Calibration query (item #7) returns a hit-rate per source-kind combination.

**Risks**: Stricter rule means fewer sell alerts, including some real material catalysts that only one source has caught yet. This is the correct trade for an asymmetric-cost decision — the user can manually override with their own information.

**Estimated size**: Small-medium. Mostly prompt engineering on the sub-agent + schema field + verification logic.

---

### Item 6 ✅ — Extract `compute_trailing_stop` to one implementation

**Problem**: The trailing stop tier table is implemented three times:
- `portfolio-evening` Step 3 (LLM follows narrative)
- `portfolio-morning` Step 3.5 (LLM follows identical narrative)
- `xtquant_bridge/bridge.py` (Python, every 30s)

Three implementations, one logic. Will drift.

**Change**:

1. **New tool** `src/tools/portfolio/trailing-stop.ts`:
   ```ts
   compute_trailing_stop({
     positions: [{code, avg_cost, current_stop_loss}],
     prices:    {[code]: number}
   }) → [{
     code, old_stop, new_stop_floor, new_stop, tier, pnl_pct, action: "raise" | "noop"
   }]
   ```
   Pure function. The tier table lives here as the only source of truth.

2. **Update `portfolio-evening` Step 3** and **`portfolio-morning` Step 3.5** to:
   - Call `compute_trailing_stop`
   - For each result with `action == "raise"`, call `update_portfolio` and `audit_log` as today
   - Remove the tier table from SKILL.md narrative — replace with "call `compute_trailing_stop`, apply results"

3. **Update the bridge** `xtquant_bridge/bridge.py`:
   - Either call the tool over HTTP (bridge already has FastAPI endpoint at :7777)
   - Or duplicate the tier table with an explicit comment: `# MIRROR OF compute_trailing_stop in src/tools/portfolio/trailing-stop.ts. Update both.`

   HTTP call is cleaner but adds a runtime dependency from bridge to backend. Comment-mirror is pragmatic for a 5-row table. Pick comment-mirror with a unit test that checks both implementations against the same fixtures.

4. **Add a fixture-based test** `src/tools/portfolio/trailing-stop.test.ts` that locks the tier behavior:
   - 5 fixture positions across the tier boundaries (pnl 9%, 10%, 14%, 15%, 24%, 25%, 39%, 40%, 50%)
   - Snapshot expected new_stop for each
   - Same fixtures readable by the bridge for its own test

**Acceptance**:
- `compute_trailing_stop` exists and is called by both evening and morning skills.
- The tier table is removed from SKILL.md narratives.
- Bridge has either an HTTP call or a comment-tagged mirror with a test.

**Risks**: Behavior change if the current LLM-driven implementation has been quietly drifting from the narrative. Mitigated by test fixtures locking the exact tier boundaries and outputs.

**Estimated size**: Small. ~150 lines of new code, mostly tests. Two SKILL.md cleanups.

---

### Item 7 ✅ — Skipped-trade calibration loop

**Problem**: `track_skipped_trade` writes to `.finclaw/scratchpad/skipped-trades/`. The weekly `skip-review` skill exists. Nothing currently feeds calibration back into the verdict gate. The system has data on whether `Cautiously bearish` skips were good calls, but doesn't use it.

**Change**:

1. **Add `evaluate_skipped_trades` tool**: scans skip records older than 5 trading days, fetches each ticker's price 5 trading days post-skip, joins to compute return, returns aggregates:
   ```ts
   {
     by_verdict: {
       "Bullish":            {count, mean_5d_return, win_rate},
       "Cautiously bullish": {...},
       "Neutral":            {...},
       "Cautiously bearish": {...},
       "Bearish":            {...}
     },
     by_source: { research_desk: {...}, evening_filter: {...}, ... }
   }
   ```

2. **Wire it into `research-desk` Step 1**: read last 30 days of skip aggregates. If `Cautiously bearish` skips have >+5% mean 5d return (i.e., we're skipping good trades), the SKILL.md prompt receives a context line: "Calibration note: Cautiously bearish verdicts in the last 30d had +X% mean 5d return — consider whether this verdict should pass through the gate." This is *not* a hard rule change — it's a context bias that the LLM allocator sees.

3. **Periodic report**: `skip-review` skill (weekly) reads the same aggregate and produces a Feishu summary. Include the source-kind hit rate from item #5.

4. **Persist to lessons store** (`src/memory/lessons.ts`): on weekly run, write a calibration entry like "Cautiously bearish verdicts in {sector} were predictive in {N}/{M} cases over last 90 days." Bull/Bear debaters already pull lessons by ticker/role — extend to pull by verdict-tier.

**Acceptance**:
- `evaluate_skipped_trades` returns non-zero aggregates after 5 days of the system being live with skip tracking.
- Research-desk SKILL.md receives the calibration context line.
- Weekly skip-review Feishu post includes hit-rate by verdict tier.
- Lessons store has a `calibration` lesson type.

**Risks**: Sample size is small for a retail account — hit rates on 10 skips are noisy. Mitigated by reporting confidence intervals and not feeding the bias into the prompt until a minimum sample (say, 20 skips per tier) is met.

**Estimated size**: Medium. New tool, one orchestrator integration, one weekly summary path, one lessons-store schema addition.

---

## Part 4 — Sequencing & Dependencies

```
Item 1 (collapse manage-portfolio) ─────────┐
Item 2 (risk_limits truth) ─────────────────┤
                                            ├──> stable spine, ready for items 4–7
Item 3 (freshness contract) ────────────────┤
                                            │
Item 6 (compute_trailing_stop) ─────────────┘
                                            │
                                            ▼
Item 4 (emit_decision primitive) ──────────────> unlocks Item 5 + Item 7
                                            │
                                            ▼
Item 5 (intraday two-source) ───────────────┐
                                            ├──> calibration data
Item 7 (skip calibration) ──────────────────┘
```

- Items 1, 2, 3, 6 are independent and can land in any order. They're cleanup that pays for itself.
- Item 4 is the architecture move. Land before items 5 and 7 because both use the new schemas.
- Item 5 is the live-money risk fix. Highest priority for trader-side safety.
- Item 7 closes the loop and benefits from data accumulated after items 4 and 5 ship.

**Suggested merge order if I were doing this**:
1. Item 6 first — small, locks in test fixtures, low risk.
2. Item 2 — once tests exist, refactoring constants is safe.
3. Item 3 — tighten the contract before more work depends on it.
4. Item 1 — delete the dead branch.
5. Item 4 — the architecture work.
6. Item 5 — live-money fix, gated on item 4's schemas.
7. Item 7 — calibration, runs over time.

---

## Part 5 — Open Questions

These are decisions the implementer should make before writing code, not assumptions to encode silently.

1. **Item 2**: should `max_position_pct` (35%) be a *target* (allocation aims for this) or a *cap* (allocation cannot exceed)? Current behavior is mixed — allocation_facts uses 50% as the headroom calc, but narrative says 35% is the limit. Pick one. My recommendation: 35% as soft target (`compute_allocation_facts` warns above it), 50% as hard cap (`apply_allocation_floors` trims above it).

2. **Item 3**: when freshness is `stale` (4–8h), is the 5-minute Feishu confirmation worth the friction? An alternative: always run, but downgrade conviction one tier and use 5% stops. Less safe but no human-in-loop dependency.

3. **Item 4**: should `emit_decision` be called by the agent that *makes* the decision, or by a thin wrapper agent? If the former, every agent needs the tool in its allowlist. If the latter, you trade one indirection for one less tool per agent.

4. **Item 5**: what's "self-media"? CNN-style classification of every Chinese financial source is ambiguous (is 财联社 a wire or self-media?). Need to ship a domain whitelist and iterate. Concrete starter list:
   - **Tier 1 (counts as independent always)**: 新华社, CCTV, 人民日报, 上交所/深交所 announcements (CNINFO), CSRC notices
   - **Tier 2 (counts as one source, two needed)**: 财联社, 第一财经, 21世纪经济报道, 证券时报, 中国证券报, 上海证券报
   - **Tier 3 (does not count toward independence)**: xueqiu posts, weibo, 雪球, anything `*.zhihu.com`, anonymous self-media on toutiao/baijiahao

5. **Item 7**: should calibration adjust the gate automatically or only inform via prompt? Auto-adjust is faster but risks overfitting on 30 samples. Prompt-only keeps the human in the loop. Start prompt-only.

---

## Appendix A — Files Touched

**Item 1**: `src/skills/manage-portfolio/SKILL.md`, `src/skills/portfolio-construct/SKILL.md` (delete), `agents/portfolio-manager.md`

**Item 2**: `src/tools/portfolio/portfolio-state.ts`, `src/tools/portfolio/allocation-floors.ts`, `src/tools/portfolio/portfolio-metrics.ts`, all of `src/skills/**/*.md`, `agents/portfolio-manager.md`

**Item 3**: `src/skills/portfolio-evening/SKILL.md`, `src/skills/portfolio-morning/SKILL.md`, `src/tools/notify/feishu.ts` (no change, just used)

**Item 4**: new `src/tools/decisions/emit-decision.ts`, new `src/tools/decisions/schemas.ts`, new `src/tools/decisions/read-decision.ts`, `src/tools/registry.ts`, `agents/trading-research-brief.md`, `agents/position-reviewer.md`, `agents/intraday-catalyst-check.md` (or wherever it lives), `src/skills/research-desk/SKILL.md`, `src/skills/portfolio-evening/SKILL.md`

**Item 5**: `agents/intraday-catalyst-check.md` (or src/skills/intraday-catalyst-check/SKILL.md), `src/tools/decisions/schemas.ts`

**Item 6**: new `src/tools/portfolio/trailing-stop.ts`, new `src/tools/portfolio/trailing-stop.test.ts`, `src/skills/portfolio-evening/SKILL.md`, `src/skills/portfolio-morning/SKILL.md`, `xtquant_bridge/bridge.py`

**Item 7**: new `src/tools/portfolio/evaluate-skipped-trades.ts`, `src/skills/research-desk/SKILL.md`, `src/skills/skip-review/SKILL.md`, `src/memory/lessons.ts`

---

## Appendix B — Anti-Goals (things this plan explicitly does not do)

- **No new analyst types.** The four-analyst structure (fundamentals, market, news-macro, sentiment) is fine.
- **No changes to the Bull/Bear debate format.** It works.
- **No move to a different LLM provider.** DeepSeek default is right for China deployment.
- **No changes to the SQLite memory store schema.** Lessons + FTS5 chunks are appropriate.
- **No new UI work.** Frontend stays as-is.
- **No expansion of the asset universe (HK, US, crypto).** A-share focus is the system's edge.

The goal is coherence, not features. Every change above strengthens an existing capability or removes drift between two implementations of the same logic.
