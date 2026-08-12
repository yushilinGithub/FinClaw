/**
 * Live portfolio metrics — computes unrealized P&L, weights, drawdown.
 *
 * Pure calculation. Agent must fetch current prices via get_sina_stock_info
 * (or xtquant_live for broker-feed prices during market hours) and pass them in.
 *
 * Updates high_watermark in portfolio.json if a new peak total value is reached.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const PORTFOLIO_FILE = join(process.cwd(), '.finclaw', 'portfolio.json');

export const CALC_PORTFOLIO_METRICS_DESCRIPTION = `
Compute live portfolio metrics: unrealized P&L per position, total return,
position weights, drawdown from high watermark, and concentration warnings.

## When to Use
- Morning health check before any trading decisions
- After any buy or sell to refresh state
- Whenever the user asks "how is my portfolio doing?" / "P&L" / "持仓表现"
- During EOD reflection to log a daily snapshot

## Inputs
- prices: object mapping stock code → current price in CNY
  e.g. {"600519": 1685.50, "000858": 148.20}
- log_snapshot (optional, default false): if true, appends today's snapshot
  to daily_snapshots in portfolio.json (use only at EOD reflection)

## Returns
- positions_with_pnl: per-position [code, name, shares, avg_cost, current_price,
  market_value, unrealized_pnl, unrealized_pnl_pct, weight_pct]
- total_market_value: positions market value + cash
- total_return_pct: (market_value − initial_capital) / initial_capital × 100
- realized_pnl: sum of historical realized P&L from trade_history
- unrealized_total: sum of unrealized P&L across positions
- high_watermark: peak portfolio value ever recorded (auto-updated if new peak)
- drawdown_pct: (high_watermark − current_market_value) / high_watermark × 100
- cash_weight_pct: cash / total_market_value × 100
- concentration_warnings: list of positions exceeding max_position_pct
- missing_prices: positions whose code wasn't in the prices input
- drawdown_state: 'normal' | 'warning' | 'critical' — circuit breaker tier
- drawdown_threshold_warning_pct: drawdown level that triggers WARNING tier
- drawdown_threshold_critical_pct: drawdown level that triggers CRITICAL tier
- recommended_action: human-readable summary of action implied by drawdown_state

## Notes
- If a position is held but no price provided, it's listed in missing_prices and
  excluded from unrealized P&L (uses cost basis as fallback for total_market_value).
- High watermark only updates upward — never decreases (ratchet behavior).
- Weights are computed against total_market_value (positions + cash).
- Drawdown circuit breaker:
  - normal:   drawdown < (max × 0.67)            → continue normally
  - warning:  drawdown ∈ [max × 0.67, max)        → no new buys, tighten stops 2%
  - critical: drawdown ≥ max                      → halt trading, halve positions
  - max defaults to risk_limits.max_portfolio_drawdown_pct (default 15%)
`.trim();

interface Position {
  code: string;
  name: string;
  shares: number;
  avg_cost: number;
  purchase_date: string;
  catalyst: string;
  stop_loss: number;
  target?: number;
  sector?: string;
  notes?: string;
}

interface RiskLimits {
  max_positions?: number;
  max_position_pct?: number;
  min_cash_reserve_pct?: number;
  stop_loss_default_pct?: number;
  max_portfolio_drawdown_pct?: number;
}

interface DailySnapshot {
  date: string;
  total_market_value: number;
  cash: number;
  unrealized_pnl: number;
  total_return_pct: number;
  drawdown_pct: number;
  position_count: number;
}

interface Portfolio {
  initial_capital?: number;
  total_capital: number;
  cash: number;
  positions: Position[];
  trade_history: Array<{ date: string; action: 'buy' | 'sell'; code: string; name: string; shares: number; price: number; amount: number; reason?: string }>;
  high_watermark?: number;
  risk_limits?: RiskLimits;
  daily_snapshots?: DailySnapshot[];
  last_updated: string;
  notes?: string;
}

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
      last_updated: new Date().toISOString(),
    };
  }
}

async function save(p: Portfolio): Promise<void> {
  await mkdir(join(process.cwd(), '.finclaw'), { recursive: true });
  p.last_updated = new Date().toISOString();
  await writeFile(PORTFOLIO_FILE, JSON.stringify(p, null, 2), 'utf-8');
}

function computeRealizedPnL(p: Portfolio): number {
  // Match buys to sells FIFO by code. Realized P&L = sum over sells of (sell_price - matched_buy_price) * shares.
  const buyQueues: Record<string, Array<{ shares: number; price: number }>> = {};
  let realized = 0;

  for (const t of p.trade_history) {
    if (t.action === 'buy') {
      if (!buyQueues[t.code]) buyQueues[t.code] = [];
      buyQueues[t.code].push({ shares: t.shares, price: t.price });
    } else {
      let toSell = t.shares;
      const queue = buyQueues[t.code] ?? [];
      while (toSell > 0 && queue.length > 0) {
        const lot = queue[0];
        const matched = Math.min(toSell, lot.shares);
        realized += matched * (t.price - lot.price);
        lot.shares -= matched;
        toSell -= matched;
        if (lot.shares === 0) queue.shift();
      }
    }
  }
  return Math.round(realized * 100) / 100;
}

export const calcPortfolioMetricsTool = new DynamicStructuredTool({
  name: 'calc_portfolio_metrics',
  description: 'Compute live portfolio P&L, weights, drawdown using current prices.',
  schema: z.object({
    prices: z.record(z.string(), z.number()).describe(
      'Map of stock code (bare 6-digit) → current price in CNY. e.g. {"600519": 1685.50}'
    ),
    log_snapshot: z.boolean().optional().describe(
      'If true, append today\'s snapshot to daily_snapshots in portfolio.json. Use at EOD reflection.'
    ),
  }),
  func: async ({ prices, log_snapshot }) => {
    const p = await read();
    const initial = p.initial_capital ?? p.total_capital;
    const limits = p.risk_limits ?? {};
    const maxPosPct = limits.max_position_pct ?? 35;

    let positionsMV = 0;
    let unrealizedTotal = 0;
    const missing: string[] = [];

    const positionsWithPnL = p.positions.map(pos => {
      const currentPrice = prices[pos.code];
      if (currentPrice === undefined) {
        missing.push(pos.code);
        const fallbackMV = pos.shares * pos.avg_cost;
        positionsMV += fallbackMV;
        return {
          code: pos.code,
          name: pos.name,
          shares: pos.shares,
          avg_cost: pos.avg_cost,
          current_price: null as number | null,
          market_value: Math.round(fallbackMV * 100) / 100,
          unrealized_pnl: 0,
          unrealized_pnl_pct: 0,
          weight_pct: 0,
          stop_loss: pos.stop_loss,
          target: pos.target ?? null,
        };
      }
      const mv = pos.shares * currentPrice;
      const pnl = (currentPrice - pos.avg_cost) * pos.shares;
      const pnlPct = ((currentPrice - pos.avg_cost) / pos.avg_cost) * 100;
      positionsMV += mv;
      unrealizedTotal += pnl;
      return {
        code: pos.code,
        name: pos.name,
        shares: pos.shares,
        avg_cost: pos.avg_cost,
        current_price: currentPrice,
        market_value: Math.round(mv * 100) / 100,
        unrealized_pnl: Math.round(pnl * 100) / 100,
        unrealized_pnl_pct: Math.round(pnlPct * 100) / 100,
        weight_pct: 0, // filled below
        stop_loss: pos.stop_loss,
        target: pos.target ?? null,
      };
    });

    const totalMV = positionsMV + p.cash;

    // Fill weights now that totalMV is known
    for (const pos of positionsWithPnL) {
      pos.weight_pct = totalMV > 0 ? Math.round((pos.market_value / totalMV) * 1000) / 10 : 0;
    }

    const cashWeight = totalMV > 0 ? Math.round((p.cash / totalMV) * 1000) / 10 : 100;
    const totalReturnPct = Math.round(((totalMV - initial) / initial) * 10000) / 100;
    const realizedPnL = computeRealizedPnL(p);

    // High watermark — ratchet upward only
    const prevHWM = p.high_watermark ?? initial;
    const newHWM = Math.max(prevHWM, totalMV);
    const drawdownPct = newHWM > 0 ? Math.round(((newHWM - totalMV) / newHWM) * 10000) / 100 : 0;

    const concentrationWarnings = positionsWithPnL
      .filter(pos => pos.weight_pct > maxPosPct)
      .map(pos => ({
        code: pos.code,
        name: pos.name,
        weight_pct: pos.weight_pct,
        limit_pct: maxPosPct,
      }));

    // Drawdown circuit breaker — three tiers based on max_portfolio_drawdown_pct
    const ddCritical = limits.max_portfolio_drawdown_pct ?? 15;
    const ddWarning = Math.round(ddCritical * 0.67 * 100) / 100;
    let drawdownState: 'normal' | 'warning' | 'critical';
    let recommendedAction: string;
    if (drawdownPct >= ddCritical) {
      drawdownState = 'critical';
      recommendedAction = `CRITICAL drawdown ${drawdownPct}% ≥ ${ddCritical}% — halt trading, halve all positions, send alert`;
    } else if (drawdownPct >= ddWarning) {
      drawdownState = 'warning';
      recommendedAction = `WARNING drawdown ${drawdownPct}% ≥ ${ddWarning}% — block new buys, tighten all stops by 2%, send alert`;
    } else {
      drawdownState = 'normal';
      recommendedAction = `Drawdown ${drawdownPct}% within tolerance (warning at ${ddWarning}%, critical at ${ddCritical}%)`;
    }

    // Persist HWM update + optional daily snapshot
    let stateUpdated = false;
    if (newHWM > prevHWM) {
      p.high_watermark = newHWM;
      stateUpdated = true;
    }
    if (log_snapshot) {
      const today = new Date().toISOString().slice(0, 10);
      if (!p.daily_snapshots) p.daily_snapshots = [];
      // Replace today's snapshot if it already exists
      p.daily_snapshots = p.daily_snapshots.filter(s => s.date !== today);
      p.daily_snapshots.push({
        date: today,
        total_market_value: Math.round(totalMV * 100) / 100,
        cash: p.cash,
        unrealized_pnl: Math.round(unrealizedTotal * 100) / 100,
        total_return_pct: totalReturnPct,
        drawdown_pct: drawdownPct,
        position_count: p.positions.length,
      });
      // Keep last 365 snapshots
      if (p.daily_snapshots.length > 365) {
        p.daily_snapshots = p.daily_snapshots.slice(-365);
      }
      stateUpdated = true;
    }
    if (stateUpdated) await save(p);

    return formatToolResult({
      as_of: new Date().toISOString(),
      initial_capital: initial,
      cash: p.cash,
      positions_with_pnl: positionsWithPnL,
      total_market_value: Math.round(totalMV * 100) / 100,
      total_return_pct: totalReturnPct,
      realized_pnl: realizedPnL,
      unrealized_total: Math.round(unrealizedTotal * 100) / 100,
      high_watermark: Math.round(newHWM * 100) / 100,
      drawdown_pct: drawdownPct,
      drawdown_state: drawdownState,
      drawdown_threshold_warning_pct: ddWarning,
      drawdown_threshold_critical_pct: ddCritical,
      recommended_action: recommendedAction,
      cash_weight_pct: cashWeight,
      position_count: p.positions.length,
      concentration_warnings: concentrationWarnings,
      missing_prices: missing,
      snapshot_logged: !!log_snapshot,
    });
  },
});
