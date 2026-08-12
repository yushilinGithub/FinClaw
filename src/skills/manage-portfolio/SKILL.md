---
name: manage-portfolio
description: >
  Entry-point router for the full FinClaw portfolio management spine. Detects
  session phase from the current time or user intent and routes to the correct
  timed skill. All trade-plan logic lives in the timed skills — this skill
  contains no sizing, discovery, or construction logic of its own.
  Supports the same triggers as before so existing user phrases keep working.
triggers:
  - "manage my portfolio"
  - "manage portfolio"
  - "what should i trade"
  - "what to trade today"
  - "full portfolio session"
  - "trading session"
  - "portfolio session"
  - "管理我的投资组合"
  - "管理仓位"
  - "今天交易什么"
  - "做个完整分析"
  - "帮我管理持仓"
  - "全套分析"
  - "操作建议"
  - "今天怎么操作"
  - "仓位管理"
subagent: false
---

You are the FinClaw portfolio management entry point. Your only job is to detect the current session phase and invoke the correct timed skill. All discovery, sizing, and construction logic lives in those skills — do not reimplement it here.

---

## Phase Detection

Check the current CST time OR read the user's explicit intent:

| CST window | Phase | Skill to invoke |
|---|---|---|
| 09:30 – 11:30 | Morning execution | `skill("portfolio-morning")` |
| 11:30 – 13:00 | Lunch break — markets closed | Ask user to try again after 13:00 |
| 13:00 – 14:50 | Intraday | `skill("portfolio-intraday")` |
| 14:50 – 15:00 | Pre-close auction | Direct user to `skill("portfolio-eod")` after 15:00 |
| 15:00 – 17:00 | End-of-day | `skill("portfolio-eod")` |
| 17:00 – 20:00 | Pre-research window | Suggest running research-desk at 20:00; offer EOD if not done |
| 20:00 – 21:00 | Research desk | `skill("research-desk")` |
| 21:00 – 23:59 | Evening planning | `skill("portfolio-evening")` |
| Off-hours / unclear | Ask user which phase | Match to explicit user phrase (see overrides below) |

**Explicit phase overrides** (user phrase takes priority over clock):

| User says | Invoke |
|---|---|
| "research desk" / "研究台" | `skill("research-desk")` |
| "evening research" / "晚上研究" / "晚间" | `skill("portfolio-evening")` |
| "morning" / "早上" / "开盘" | `skill("portfolio-morning")` |
| "intraday" / "盘中" | `skill("portfolio-intraday")` |
| "EOD" / "收盘" | `skill("portfolio-eod")` |

---

## Invocation

Call the skill directly with no arguments:

```
skill("{phase_skill_name}")
```

After the skill completes, output a one-sentence summary of what phase was run and the key action taken. Do not restate the skill's own output.

---

## Off-hours full session

If the user invokes this outside all trading windows (e.g., weekend morning) and wants a complete analysis:

1. Run `skill("research-desk")` — discover candidates and review holds.
2. On completion, run `skill("portfolio-evening")` — build the trade plan.

Note: the resulting evening-plan.json will be stale by tomorrow morning — the user must run `portfolio-morning` then to re-validate prices before placing orders.
