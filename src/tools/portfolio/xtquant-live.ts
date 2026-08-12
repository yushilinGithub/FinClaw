/**
 * XtQuant live bridge tool — calls the Python bridge at localhost:7777.
 *
 * The bridge (xtquant_bridge/bridge.py) runs on Windows alongside MiniQMT
 * and provides: real-time prices from XtQuant, broker positions, order placement,
 * and automatic stop-loss execution.
 *
 * If the bridge is not running, most actions fall back gracefully with an error
 * message rather than throwing — so the agent can detect bridge status and
 * advise the user to start it.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const BRIDGE_URL = process.env.XTQUANT_BRIDGE_URL ?? 'http://127.0.0.1:7777';
const TIMEOUT_MS = 5000;
const HALT_FILE  = join(process.cwd(), '.finclaw', 'trading_halt.json');

function isTradingHalted(): { halted: boolean; at?: string } {
  try {
    const data = JSON.parse(readFileSync(HALT_FILE, 'utf-8')) as { halted?: boolean; at?: string };
    return { halted: Boolean(data.halted), at: data.at };
  } catch {
    return { halted: false };
  }
}

function isNoTradeWindow(): boolean {
  // CST = UTC+8
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const t = now.getHours() * 60 + now.getMinutes();
  return (t >= 9 * 60 + 30 && t <= 9 * 60 + 40) || (t >= 14 * 60 + 50 && t <= 15 * 60);
}

export const XTQUANT_LIVE_DESCRIPTION = `
Access the XtQuant/MiniQMT broker bridge for live prices, positions, and order execution.

## When to Use
- **User asks "list my stocks", "check my portfolio", "show my positions", "我的持仓", "持仓情况"
  → ALWAYS use action=get_live_positions first** (reconciles + merges real-time broker data)
- During morning execution phase to check if stop-loss orders fired automatically overnight
- To place actual buy/sell orders via MiniQMT (requires bridge running on Windows)
- To push current prices from Sina to the bridge for real-time stop-loss monitoring
- To get broker-side position state (may differ from portfolio.json after fills)
- To check bridge status (is it running? is XtQuant connected?)

## Bridge Setup
The bridge runs as a Python process on Windows:
  cd xtquant_bridge && python bridge.py --account <account_id> --broker-path <miniqmt_path>
For dev/testing without MiniQMT: python bridge.py --mock

## Actions

### status
Check if bridge is running and XtQuant is connected.
Returns: ok, mock_mode, subscribed_codes, auto_executions_today (stop-loss fires),
target_executions_today (take-profit fires).

## Bridge auto-execution behaviors
While running, the bridge enforces these rules deterministically without LLM involvement:
- **Stop-loss**: if current_price ≤ position.stop_loss → market sell.
- **Target hit**: if current_price ≥ position.target → market sell. Once per
  position per day (will not re-fire if target re-touched after a partial fill).
  Omit the \`target\` field on a position to opt out.
- **Trailing-stop ratchet (intraday)**: every 30s, raises position.stop_loss
  per the trailing tier table (P&L ≥10% → +2% above entry; ≥15% → breakeven;
  ≥25% → −8% trail; ≥40% → −10% trail). Stops only ever ratchet up. Mirrors
  the evening session Step 3 logic so positions don't have to wait until 9 PM
  for protection upgrades.

### get_prices
Get latest real-time prices for all subscribed position codes.
Returns: {code → price} map from broker feed

### push_prices
Push Sina-fetched prices to the bridge so it can check stop-losses.
Requires: prices object {bare_code → price}
Use after fetching prices via get_sina_stock_info during non-market-watch hours.

### get_positions
Get current positions directly from XtQuant/broker (may differ from portfolio.json).
Useful to reconcile after unexpected fills or bridge-executed stops.

### get_account
Get cash and total asset value from broker.

### place_orders
Place buy or sell orders via MiniQMT.
Requires: orders array with action, code, shares, price, price_type
price_type: "limit" (default) or "market"
All shares must be multiples of 100.

### cancel_order
Cancel a pending order by order_id (from place_orders response).

### reconcile
Compare portfolio.json against actual broker positions. Detects: missing positions,
extra positions, share count mismatches, cash drift. Auto-corrects minor cash drift
and share count differences (broker is authoritative). Returns blocks_trading=true
if discrepancies require manual resolution before trading can proceed.
ALWAYS call reconcile as the first action in the morning execution session.

### get_live_positions
Reconcile, then return a unified real-time view of all positions merging:
- Broker: live shares, can_sell volume (T+1), market value, live price
- portfolio.json: avg_cost, stop_loss, target, catalyst, sector
- Computed: unrealized P&L (CNY + %), stop distance %
Use this whenever the user asks "check my portfolio" or "show my positions".
`.trim();

type BridgeAction = 'status' | 'get_prices' | 'push_prices' | 'get_positions' | 'get_account' | 'place_orders' | 'cancel_order' | 'reconcile' | 'get_live_positions';

async function callBridge(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BRIDGE_URL}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Bridge HTTP ${res.status}: ${text}`);
    }
    return await res.json();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ECONNREFUSED') || msg.includes('fetch failed') || msg.includes('abort')) {
      throw new Error('XtQuant bridge is not running. Start it on Windows: cd xtquant_bridge && python bridge.py --mock (dev) or python bridge.py --account <id> --broker-path <path> (live)');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const xtquantLiveTool = new DynamicStructuredTool({
  name: 'xtquant_live',
  description: 'Call the XtQuant/MiniQMT bridge for live prices, broker positions, and order execution.',
  schema: z.object({
    action: z.enum(['status', 'get_prices', 'push_prices', 'get_positions', 'get_account', 'place_orders', 'cancel_order', 'reconcile', 'get_live_positions'])
      .describe('What to do with the bridge'),
    prices: z.record(z.string(), z.number()).optional()
      .describe('push_prices: map of bare stock code → price in CNY, e.g. {"600519": 1685.5}'),
    orders: z.array(z.object({
      action: z.enum(['buy', 'sell']),
      code: z.string().describe('Bare 6-digit stock code'),
      shares: z.number().describe('Number of shares (must be multiple of 100)'),
      price: z.number().describe('Order price in CNY'),
      price_type: z.enum(['limit', 'market']).optional().default('limit'),
      reason: z.string().optional().describe('Order reason/remark for broker log'),
    })).optional().describe('place_orders: list of orders to execute'),
    order_id: z.number().optional().describe('cancel_order: the order_id to cancel'),
  }),
  func: async ({ action, prices, orders, order_id }) => {
    try {
      let result: unknown;

      switch (action as BridgeAction) {
        case 'status':
          result = await callBridge('/status');
          break;
        case 'get_prices':
          result = await callBridge('/prices');
          break;
        case 'push_prices':
          if (!prices || Object.keys(prices).length === 0) {
            return formatToolResult({ error: 'push_prices requires a non-empty prices object' });
          }
          result = await callBridge('/prices', 'POST', { prices });
          break;
        case 'get_positions':
          result = await callBridge('/positions');
          break;
        case 'get_account':
          result = await callBridge('/account');
          break;
        case 'place_orders': {
          if (!orders || orders.length === 0) {
            return formatToolResult({ error: 'place_orders requires a non-empty orders array' });
          }
          // Kill switch — check before any broker call
          const haltState = isTradingHalted();
          if (haltState.halted) {
            return formatToolResult({
              error: 'trading_halted',
              halted_at: haltState.at,
              hint: 'Send "RESUME" or "恢复交易" via Feishu to re-enable trading.',
            });
          }
          // No-trade window secondary check (primary is in bridge)
          if (isNoTradeWindow()) {
            return formatToolResult({
              error: 'no_trade_window',
              hint: 'Orders blocked during 09:30–09:40 and 14:50–15:00 CST. Try again after the window.',
            });
          }
          // Validate lot sizes
          const invalid = orders.filter(o => o.shares % 100 !== 0);
          if (invalid.length > 0) {
            return formatToolResult({
              error: `Invalid lot sizes — shares must be multiples of 100`,
              invalid_orders: invalid.map(o => ({ code: o.code, shares: o.shares })),
            });
          }
          result = await callBridge('/orders', 'POST', { orders });
          break;
        }
        case 'cancel_order':
          if (order_id === undefined) {
            return formatToolResult({ error: 'cancel_order requires order_id' });
          }
          result = await callBridge('/cancel', 'POST', { order_id });
          break;
        case 'reconcile':
          result = await callBridge('/reconcile');
          break;

        case 'get_live_positions': {
          // Step 1: reconcile — auto-correct state, detect blocking discrepancies
          const rec = await callBridge('/reconcile') as {
            clean: boolean;
            blocks_trading: boolean;
            discrepancies: Array<{ type: string; code?: string; action: string; diff?: number }>;
            auto_corrections: string[];
            source: string;
          };

          // Step 2: fetch broker positions + account in parallel
          const [brokerData, accountData] = await Promise.all([
            callBridge('/positions') as Promise<{
              positions: Array<{ code: string; name?: string; volume: number; can_use: number; market_value: number }>;
              source: string;
            }>,
            callBridge('/account') as Promise<{ cash: number; total: number; market_value?: number; source: string }>,
          ]);

          // Step 3: load portfolio.json metadata (stop_loss, avg_cost, catalyst, etc.)
          let metaMap = new Map<string, Record<string, unknown>>();
          try {
            const raw = readFileSync(join(process.cwd(), '.finclaw', 'portfolio.json'), 'utf-8');
            const pf = JSON.parse(raw) as { positions: Array<Record<string, unknown>> };
            metaMap = new Map(pf.positions.map(p => [p['code'] as string, p]));
          } catch {
            // portfolio.json missing — metadata will be empty
          }

          // Step 4: merge into unified live positions
          const positions = brokerData.positions.map(bp => {
            const meta = metaMap.get(bp.code) ?? {};
            // market_price is now always populated by the bridge (tick feed or avg_cost fallback)
            const bpAny = bp as Record<string, unknown>;
            const livePrice: number = (bpAny['market_price'] as number | undefined)
              || (bp.volume > 0 ? Math.round((bp.market_value / bp.volume) * 1000) / 1000 : 0);
            // Prefer portfolio.json avg_cost; fall back to broker's open_price (now always present);
            // last resort: live price — means P&L unknown, shown as null not 0
            const brokerAvgCost = bpAny['open_price'] as number | undefined;
            const avgCost = (meta['avg_cost'] as number | undefined) ?? brokerAvgCost ?? livePrice;
            const avgCostSource = (meta['avg_cost'] as number | undefined) ? 'portfolio'
              : brokerAvgCost ? 'broker' : 'unknown';
            const pnlCny = Math.round((livePrice - avgCost) * bp.volume * 100) / 100;
            const pnlPct = avgCost > 0 && avgCostSource !== 'unknown'
              ? Math.round((livePrice - avgCost) / avgCost * 10000) / 100
              : null;
            const stopLoss = meta['stop_loss'] as number | undefined;
            const stopDistPct = stopLoss && livePrice > 0
              ? Math.round((livePrice - stopLoss) / livePrice * 10000) / 100
              : null;

            return {
              code:             bp.code,
              name:             (meta['name'] as string | undefined) ?? bp.name ?? bp.code,
              shares:           bp.volume,
              can_sell:         bp.can_use,
              t1_locked:        bp.volume - bp.can_use,
              avg_cost:         avgCost,
              live_price:       livePrice,
              market_value:     bp.market_value,
              unrealized_pnl:   pnlCny,
              pnl_pct:          pnlPct,
              stop_loss:         stopLoss,
              stop_distance_pct: stopDistPct,
              target:            meta['target'],
              catalyst:          meta['catalyst'],
              sector:            meta['sector'],
              avg_cost_source:   avgCostSource,  // 'portfolio' | 'broker' | 'unknown'
            };
          });

          const totalMarketValue = positions.reduce((s, p) => s + p.market_value, 0);
          const totalUnrealizedPnl = positions.reduce((s, p) => s + p.unrealized_pnl, 0);

          result = {
            positions,
            cash:               accountData.cash,
            total_asset:        accountData.total,
            total_market_value: Math.round(totalMarketValue * 100) / 100,
            total_unrealized_pnl: Math.round(totalUnrealizedPnl * 100) / 100,
            reconcile_clean:    rec.clean,
            auto_corrections:   rec.auto_corrections,
            blocks_trading:     rec.blocks_trading,
            discrepancies:      rec.blocks_trading ? rec.discrepancies : [],
            data_source:        brokerData.source,
          };
          break;
        }

        default:
          return formatToolResult({ error: `Unknown action: ${action}` });
      }

      return formatToolResult(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return formatToolResult({
        bridge_error: msg,
        bridge_url: BRIDGE_URL,
        hint: 'If bridge is not running, start it: cd xtquant_bridge && python bridge.py --mock',
      });
    }
  },
});
