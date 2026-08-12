/**
 * request_trade_approval — sends an interactive Feishu card for a pending buy order.
 *
 * The agent calls this instead of xtquant_live(place_orders) for buy decisions.
 * Execution is asynchronous: the card-action handler in server.ts places the actual
 * order when the user taps Approve. The agent does not wait or poll.
 *
 * Sell orders (stop-loss exits, target hits) bypass this tool and execute directly
 * via xtquant_live — they are time-sensitive and the user has already set the stop.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { formatToolResult } from '../types.js';
import { createApproval, setMessageId } from './approval-store.js';
import { sendFeishuApprovalCard } from '../../gateway/channels/feishu/index.js';

export const REQUEST_APPROVAL_DESCRIPTION = `
Request user approval before placing a buy order. Sends an interactive card to Feishu.

## When to Use
- For every new BUY decision in the morning execution session
- For ADD-to-existing decisions (set add_to_existing=true and pass current_shares)
- Do NOT use for stop-loss sells or target-hit sells — those execute directly via xtquant_live
- Do NOT use if FEISHU_APP_ID is not configured (fall back to manual instructions instead)

## What Happens
1. Creates a pending approval record (30-minute TTL)
2. Sends an interactive Feishu card with [批准] and [拒绝] buttons
3. Returns immediately — the agent does not wait
4. When the user taps a button, the card-action handler executes or cancels the order
5. For add_to_existing: on approval, position is updated (shares += new, avg_cost recomputed)

## Returns
- approval_id: UUID to track this approval
- status: always "pending" — resolution is async
- expires_at: ISO timestamp when the approval expires
- feishu_configured: whether the card was actually sent
`.trim();

export const requestTradeApprovalTool = new DynamicStructuredTool({
  name: 'request_trade_approval',
  description: 'Send a Feishu approval card for a buy order. Returns immediately — execution is async.',
  schema: z.object({
    code: z.string().describe('Bare 6-digit stock code, e.g. "600521"'),
    name: z.string().describe('Stock name in Chinese, e.g. "华鲁恒升"'),
    shares: z.number().describe('Number of shares to buy (multiple of 100)'),
    price: z.number().describe('Limit price per share in CNY'),
    stop_loss: z.number().describe('Stop-loss price per share in CNY'),
    target: z.number().optional().describe('Price target in CNY'),
    catalyst: z.string().describe('One-line catalyst summary, e.g. "增持×3, NOT_REFLECTED, clean gates"'),
    conviction: z.enum(['HIGH', 'MEDIUM']).describe('Conviction level from stock-selection pipeline'),
    sector: z.string().optional().describe('Sector in Chinese, e.g. "化工"'),
    feishu_chat_id: z.string().optional().describe('Feishu chat ID to send the card to. Omit to use FEISHU_DEFAULT_CHAT_ID env var.'),
    add_to_existing: z.boolean().optional().describe('If true, this approval represents adding to an existing position. Requires current_shares.'),
    current_shares: z.number().optional().describe('Existing share count BEFORE the add (required when add_to_existing=true). Used to recompute avg_cost on fill.'),
  }),
  func: async ({ code, name, shares, price, stop_loss, target, catalyst, conviction, sector, feishu_chat_id, add_to_existing, current_shares }) => {
    if (shares % 100 !== 0) {
      return formatToolResult({ error: `shares must be a multiple of 100, got ${shares}` });
    }
    if (add_to_existing && (current_shares === undefined || current_shares <= 0)) {
      return formatToolResult({ error: 'add_to_existing=true requires current_shares > 0' });
    }

    const chatId = feishu_chat_id ?? process.env.FEISHU_DEFAULT_CHAT_ID ?? '';
    const approvalId = randomUUID();
    const estimatedCost = shares * price;

    // Always create the DB record
    const record = createApproval({
      id: approvalId,
      code, name, shares, price,
      stop_loss, target,
      catalyst, conviction, sector,
      feishu_chat_id: chatId || undefined,
      add_to_existing: !!add_to_existing,
      current_shares,
    });

    // Send Feishu card if configured
    let feishuConfigured = false;
    let messageId: string | undefined;

    if (chatId && process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET) {
      // For add-to-existing, fetch current avg_cost from portfolio.json so the card can preview new average
      let currentAvgCost: number | undefined;
      if (add_to_existing) {
        try {
          const { readFile } = await import('node:fs/promises');
          const { join } = await import('node:path');
          const raw = await readFile(join(process.cwd(), '.finclaw', 'portfolio.json'), 'utf-8');
          const portfolio = JSON.parse(raw) as { positions: Array<{ code: string; avg_cost: number }> };
          const pos = portfolio.positions.find(p => p.code === code);
          if (pos) currentAvgCost = pos.avg_cost;
        } catch {
          // Fallback — card will show N/A for new avg
        }
      }
      try {
        messageId = await sendFeishuApprovalCard({
          chatId, approvalId, code, name, shares, price,
          stopLoss: stop_loss, target, catalyst, conviction, sector,
          estimatedCost,
          addToExisting: add_to_existing,
          currentShares: current_shares,
          currentAvgCost,
        });
        if (messageId) setMessageId(approvalId, messageId);
        feishuConfigured = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return formatToolResult({
          approval_id: approvalId,
          status: 'pending',
          expires_at: record.expires_at,
          feishu_configured: false,
          feishu_error: msg,
          fallback: `Feishu card failed — manually approve or reject this order. Code: ${approvalId.slice(0, 8)}`,
        });
      }
    }

    return formatToolResult({
      approval_id: approvalId,
      status: 'pending',
      expires_at: record.expires_at,
      feishu_configured: feishuConfigured,
      message_id: messageId,
      order_summary: { code, name, shares, price, stop_loss, estimated_cost: estimatedCost, conviction },
      next: feishuConfigured
        ? 'Approval card sent to Feishu. Execution happens when user taps 批准.'
        : 'FEISHU_APP_ID not configured — inform user to manually approve this order.',
    });
  },
});
