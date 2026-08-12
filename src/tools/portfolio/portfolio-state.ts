/**
 * Portfolio state management — read and mutate .finclaw/portfolio.json
 *
 * Stores current A-share positions, available cash, trade history, and
 * per-position metadata (catalyst, stop_loss, purchase_date for T+1 checks).
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const PORTFOLIO_FILE = join(process.cwd(), '.finclaw', 'portfolio.json');

// ── types ──────────────────────────────────────────────────────────────────────

export interface Position {
  code: string;          // bare 6-digit: "600521"
  name: string;          // "华鲁恒升"
  shares: number;        // 500
  avg_cost: number;      // 18.40 CNY per share
  purchase_date: string; // "2026-04-22" — most recent buy date (for T+1)
  catalyst: string;      // "增持×3 NOT_REFLECTED, 业绩预增"
  stop_loss: number;     // hard stop price, e.g. 16.90
  target?: number;       // price target, e.g. 22.00
  sector?: string;       // "化工"
  notes?: string;
}

export interface TradeRecord {
  date: string;          // "2026-04-22"
  action: 'buy' | 'sell';
  code: string;
  name: string;
  shares: number;
  price: number;
  amount: number;        // shares × price
  reason?: string;
}

/**
 * Risk limits — canonical schema. All tools and SKILL.md prompts read from here.
 * Never hardcode these values in tool constants or SKILL.md narrative.
 *
 * Sizing:
 *   max_position_pct        (default 35) — soft target; compute_allocation_facts warns above it
 *   catastrophe_position_cap_pct (default 50) — hard ceiling; apply_allocation_floors trims above it
 *
 * Cash:
 *   min_cash_reserve_pct    (default 10) — compute_allocation_facts deducts from deployable cash
 *
 * Positions:
 *   max_positions           (default 6)  — max concurrent holdings
 *
 * Stops:
 *   stop_loss_default_pct   (default 8)  — default stop below avg_cost when ATR unavailable
 *
 * Drawdown circuit breaker:
 *   max_portfolio_drawdown_pct (default 15) — CRITICAL tier; WARNING at 0.67× this level
 *
 * Order limits:
 *   max_single_order_cny    (default 15000) — single order size cap
 *   max_daily_loss_pct      (default 3)     — halt buys if portfolio drops this % intraday
 *   no_trade_windows        — CST time ranges to block orders e.g. [["09:30","09:40"]]
 */
export interface RiskLimits {
  max_positions?: number;
  max_position_pct?: number;
  catastrophe_position_cap_pct?: number;
  min_cash_reserve_pct?: number;
  stop_loss_default_pct?: number;
  max_portfolio_drawdown_pct?: number;
  max_single_order_cny?: number;
  max_daily_loss_pct?: number;
  no_trade_windows?: [string, string][];
}

export interface DailySnapshot {
  date: string;              // "2026-04-25"
  total_market_value: number;
  cash: number;
  unrealized_pnl: number;
  total_return_pct: number;
  drawdown_pct: number;
  position_count: number;
}

export interface Portfolio {
  initial_capital?: number; // starting capital (immutable baseline for return calc)
  total_capital: number;    // full account size in CNY (may grow with deposits)
  cash: number;             // currently available cash
  positions: Position[];
  trade_history: TradeRecord[];
  high_watermark?: number;  // peak portfolio value ever, for drawdown calc
  risk_limits?: RiskLimits;
  daily_snapshots?: DailySnapshot[];
  last_updated: string;
  notes?: string;
}

// ── helpers ────────────────────────────────────────────────────────────────────

const DEFAULT_CAPITAL = Number(process.env.FINCLAW_INITIAL_CAPITAL ?? 50000);

async function read(): Promise<Portfolio> {
  try {
    const raw = await readFile(PORTFOLIO_FILE, 'utf-8');
    return JSON.parse(raw) as Portfolio;
  } catch {
    return {
      initial_capital: DEFAULT_CAPITAL,
      total_capital: DEFAULT_CAPITAL,
      cash: DEFAULT_CAPITAL,
      positions: [],
      trade_history: [],
      risk_limits: {
        max_positions: 6,
        max_position_pct: 35,
        min_cash_reserve_pct: 10,
        stop_loss_default_pct: 8,
        max_portfolio_drawdown_pct: 15,
      },
      last_updated: new Date().toISOString(),
    };
  }
}

async function save(portfolio: Portfolio): Promise<void> {
  await mkdir(join(process.cwd(), '.finclaw'), { recursive: true });
  portfolio.last_updated = new Date().toISOString();
  await writeFile(PORTFOLIO_FILE, JSON.stringify(portfolio, null, 2), 'utf-8');
}

function computeMetrics(p: Portfolio) {
  const total_invested = p.positions.reduce((s, pos) => s + pos.shares * pos.avg_cost, 0);
  const portfolio_value_at_cost = total_invested + p.cash;
  return {
    position_count: p.positions.length,
    total_invested: Math.round(total_invested),
    portfolio_value_at_cost: Math.round(portfolio_value_at_cost),
    cash_pct: portfolio_value_at_cost > 0 ? Math.round((p.cash / portfolio_value_at_cost) * 100) : 0,
    sectors: [...new Set(p.positions.map(pos => pos.sector).filter(Boolean))],
  };
}

// ── get_portfolio ──────────────────────────────────────────────────────────────

export const GET_PORTFOLIO_DESCRIPTION = `
Read the current portfolio state from .finclaw/portfolio.json (static snapshot).

## When to Use
- At the start of any portfolio management session, BEFORE deciding what to buy or sell
- Before running stock discovery or portfolio construction
- When the bridge is unavailable and a static view is acceptable

## Do NOT use for user-facing "show my portfolio" queries
When the user asks "list my stocks", "check my portfolio", "show my positions", "我的持仓",
or any similar phrasing — use xtquant_live with action=get_live_positions instead.
get_live_positions reconciles with the broker first and returns real-time prices and P&L.

## Returns
- initial_capital: starting capital baseline for total return calculation
- total_capital: full account size in CNY
- cash: available cash in CNY (may be stale — broker is authoritative)
- positions: current holdings — code, name, shares, avg_cost, purchase_date, catalyst, stop_loss, target
- trade_history: last 20 completed trades
- risk_limits: account risk parameters (max_positions, max_position_pct, min_cash_reserve_pct, etc.)
- high_watermark: peak portfolio value ever recorded (for drawdown calc)
- portfolio_metrics: computed values (total_invested, cash_pct, sector list)

## Notes
- Returns an empty portfolio seeded with FINCLAW_INITIAL_CAPITAL (default 50,000 CNY) and default risk limits if no file exists yet
- purchase_date is the most recent buy date; used by check_t1 to enforce T+1 sell rules
- Prices and P&L are NOT real-time — use get_live_positions for live data
`.trim();

export const getPortfolioTool = new DynamicStructuredTool({
  name: 'get_portfolio',
  description: 'Read static portfolio.json snapshot (for internal agent use before trading decisions). For user-facing portfolio queries use xtquant_live action=get_live_positions instead.',
  schema: z.object({}),
  func: async () => {
    const p = await read();
    const recentTrades = p.trade_history.slice(-20);
    return formatToolResult({
      initial_capital: p.initial_capital ?? p.total_capital,
      total_capital: p.total_capital,
      cash: p.cash,
      positions: p.positions,
      trade_history: recentTrades,
      risk_limits: p.risk_limits ?? {},
      high_watermark: p.high_watermark ?? null,
      portfolio_metrics: computeMetrics(p),
      notes: p.notes,
      last_updated: p.last_updated,
    });
  },
});

// ── update_portfolio ───────────────────────────────────────────────────────────

const positionSchema = z.object({
  code: z.string().describe('Bare 6-digit stock code, e.g. "600521"'),
  name: z.string().describe('Stock name in Chinese, e.g. "华鲁恒升"'),
  shares: z.number().describe('Number of shares held (must be multiple of 100)'),
  avg_cost: z.number().describe('Average cost per share in CNY'),
  purchase_date: z.string().describe('Most recent purchase date YYYY-MM-DD — used for T+1 enforcement'),
  catalyst: z.string().describe('Catalyst description, e.g. "增持×3 NOT_REFLECTED, 业绩预增"'),
  stop_loss: z.number().describe('Hard stop-loss price in CNY'),
  target: z.number().optional().describe('Price target in CNY'),
  sector: z.string().optional().describe('Sector in Chinese, e.g. "化工"'),
  notes: z.string().optional(),
});

export const UPDATE_PORTFOLIO_DESCRIPTION = `
Mutate the portfolio state in .finclaw/portfolio.json.

## Operations

### add_position
Add a new holding. Provide the full \`position\` object.
Also pass \`cash_delta\` (negative, e.g. -9200) to deduct the purchase cost from cash.
Example: bought 500 shares × 18.40 CNY → cash_delta = -9200

### update_position
Modify fields on an existing position. Provide \`code\` + \`updates\` (partial Position).
Use for: updating stop_loss, target, notes, or avg_cost after averaging in.

### close_position
Remove a position entirely after a sale. Provide \`code\`, \`sell_price\`, \`sell_date\`,
optional \`reason\`. Automatically appends a sell TradeRecord and restores cash.
Also pass \`cash_delta\` (positive) = shares × sell_price.

### set_cash
Override cash balance directly. Use when user reports cash from external source.

### set_total_capital
Update the total account size (e.g. user deposits more money).

### record_trade
Append a trade record without changing positions (for logging manual trades already done).

### set_notes
Update free-text portfolio notes.

## Notes
- Always call get_portfolio first to read current state before updating
- cash_delta is applied on top of current cash: new_cash = current_cash + cash_delta
- Shares must be multiples of 100 (A-share lot size)
`.trim();

const updateSchema = z.object({
  operation: z.enum([
    'add_position',
    'update_position',
    'close_position',
    'set_cash',
    'set_total_capital',
    'record_trade',
    'set_notes',
  ]).describe('The type of update to perform'),

  // add_position
  position: positionSchema.optional().describe('Full position object — required for add_position'),

  // update_position / close_position
  code: z.string().optional().describe('Stock code — required for update_position and close_position'),
  updates: z.object({
    shares: z.number().optional(),
    avg_cost: z.number().optional(),
    purchase_date: z.string().optional(),
    catalyst: z.string().optional(),
    stop_loss: z.number().optional(),
    target: z.number().optional(),
    sector: z.string().optional(),
    notes: z.string().optional(),
  }).optional().describe('Fields to update — required for update_position'),

  // close_position
  sell_price: z.number().optional().describe('Sell price per share — required for close_position'),
  sell_date: z.string().optional().describe('Sale date YYYY-MM-DD — required for close_position'),

  // cash adjustment (used with add_position and close_position)
  cash_delta: z.number().optional().describe(
    'Amount to add/subtract from cash. Negative when buying, positive when selling.'
  ),

  // set_cash
  cash: z.number().optional().describe('New absolute cash balance — required for set_cash'),

  // set_total_capital
  total_capital: z.number().optional().describe('New total capital — required for set_total_capital'),

  // record_trade
  trade: z.object({
    date: z.string(),
    action: z.enum(['buy', 'sell']),
    code: z.string(),
    name: z.string(),
    shares: z.number(),
    price: z.number(),
    amount: z.number(),
    reason: z.string().optional(),
  }).optional().describe('Trade record to append — required for record_trade'),

  // set_notes / close_position reason
  notes: z.string().optional().describe('Portfolio notes — required for set_notes'),
  reason: z.string().optional().describe('Reason for closing position'),
});

export const updatePortfolioTool = new DynamicStructuredTool({
  name: 'update_portfolio',
  description: 'Mutate portfolio state: add/update/close positions, adjust cash, log trades.',
  schema: updateSchema,
  func: async (input) => {
    const p = await read();

    switch (input.operation) {
      case 'add_position': {
        if (!input.position) throw new Error('position is required for add_position');
        const existing = p.positions.findIndex(pos => pos.code === input.position!.code);
        if (existing >= 0) {
          throw new Error(`Position ${input.position.code} already exists — use update_position to modify it`);
        }
        p.positions.push(input.position);
        if (input.cash_delta !== undefined) {
          p.cash = Math.round((p.cash + input.cash_delta) * 100) / 100;
        }
        // auto-log the buy trade
        p.trade_history.push({
          date: input.position.purchase_date,
          action: 'buy',
          code: input.position.code,
          name: input.position.name,
          shares: input.position.shares,
          price: input.position.avg_cost,
          amount: Math.round(input.position.shares * input.position.avg_cost),
        });
        break;
      }

      case 'update_position': {
        if (!input.code) throw new Error('code is required for update_position');
        if (!input.updates) throw new Error('updates is required for update_position');
        const idx = p.positions.findIndex(pos => pos.code === input.code);
        if (idx < 0) throw new Error(`Position ${input.code} not found`);
        p.positions[idx] = { ...p.positions[idx], ...input.updates };
        break;
      }

      case 'close_position': {
        if (!input.code) throw new Error('code is required for close_position');
        if (!input.sell_price) throw new Error('sell_price is required for close_position');
        if (!input.sell_date) throw new Error('sell_date is required for close_position');
        const idx = p.positions.findIndex(pos => pos.code === input.code);
        if (idx < 0) throw new Error(`Position ${input.code} not found`);
        const pos = p.positions[idx];
        const saleAmount = Math.round(pos.shares * input.sell_price);
        p.trade_history.push({
          date: input.sell_date,
          action: 'sell',
          code: pos.code,
          name: pos.name,
          shares: pos.shares,
          price: input.sell_price,
          amount: saleAmount,
          reason: input.reason,
        });
        p.positions.splice(idx, 1);
        if (input.cash_delta !== undefined) {
          p.cash = Math.round((p.cash + input.cash_delta) * 100) / 100;
        } else {
          p.cash = Math.round((p.cash + saleAmount) * 100) / 100;
        }
        break;
      }

      case 'set_cash': {
        if (input.cash === undefined) throw new Error('cash is required for set_cash');
        p.cash = input.cash;
        break;
      }

      case 'set_total_capital': {
        if (!input.total_capital) throw new Error('total_capital is required for set_total_capital');
        p.total_capital = input.total_capital;
        break;
      }

      case 'record_trade': {
        if (!input.trade) throw new Error('trade is required for record_trade');
        p.trade_history.push(input.trade);
        break;
      }

      case 'set_notes': {
        if (input.notes === undefined) throw new Error('notes is required for set_notes');
        p.notes = input.notes;
        break;
      }
    }

    await save(p);
    return formatToolResult({
      success: true,
      operation: input.operation,
      portfolio_metrics: computeMetrics(p),
      cash: p.cash,
      position_count: p.positions.length,
    });
  },
});
