/**
 * Audit trail — append-only log of every decision and execution event.
 *
 * Written by: portfolio skills (phase_started, exit_decision, buy_decision),
 *             request-approval (approval_sent), server card-action handler
 *             (approval_resolved, order_submitted). The XtQuant bridge writes
 *             its own audit.jsonl separately for broker-side events.
 *
 * Storage: .finclaw/audit.jsonl — one JSON object per line.
 * Easy to tail, grep, or import into any analysis tool.
 */

import { DynamicStructuredTool } from '@langchain/core/tools';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const AUDIT_FILE = join(process.cwd(), '.finclaw', 'audit.jsonl');

export type AuditEventType =
  | 'phase_started'
  | 'exit_decision'
  | 'buy_decision'
  | 'approval_sent'
  | 'approval_resolved'
  | 'order_submitted'
  | 'order_filled'
  | 'stop_triggered'
  | 'stop_raised'
  | 'limit_rejected'
  | 'halt_set'
  | 'halt_cleared'
  | 'reconcile_result'
  | 'drawdown_warning'
  | 'drawdown_critical'
  | 'add_decision';

export interface AuditEntry {
  ts: string;
  event: AuditEventType;
  code?: string;
  name?: string;
  shares?: number;
  price?: number;
  reason?: string;
  verdict?: string;
  approval_id?: string;
  details?: Record<string, unknown>;
}

export function writeAuditEntry(entry: Omit<AuditEntry, 'ts'>): void {
  try {
    mkdirSync(join(process.cwd(), '.finclaw'), { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    appendFileSync(AUDIT_FILE, line + '\n', 'utf-8');
  } catch {
    // Audit failure must never crash the main flow
  }
}

export const AUDIT_LOG_DESCRIPTION = `
Append an event to the audit trail at .finclaw/audit.jsonl.

## When to Use
Call at key decision and execution points during portfolio phases:
- phase_started: at the beginning of morning, evening, and EOD sessions
- exit_decision: when marking a position as EXIT (include reason and rule that fired)
- buy_decision: when selecting a stock as BUY (include conviction and catalyst)
- approval_sent: after request_trade_approval sends a Feishu card
- order_submitted: before calling xtquant_live(place_orders) for a sell
- stop_triggered: when check_stop_loss returns triggered positions
- limit_rejected: when xtquant_live returns a hard-limit rejection error
- halt_set / halt_cleared: when trading halt status changes

## Notes
- Call is fire-and-forget — always succeeds (errors are silently ignored)
- Do not audit routine data fetches (get_portfolio, get_sina_stock_info, etc.)
- Keep reason/verdict fields concise — one sentence max
`.trim();

export const auditLogTool = new DynamicStructuredTool({
  name: 'audit_log',
  description: 'Append a structured event to the audit trail. Fire-and-forget.',
  schema: z.object({
    event: z.enum([
      'phase_started', 'exit_decision', 'buy_decision',
      'approval_sent', 'approval_resolved', 'order_submitted',
      'order_filled', 'stop_triggered', 'stop_raised', 'limit_rejected',
      'halt_set', 'halt_cleared', 'reconcile_result',
      'drawdown_warning', 'drawdown_critical', 'add_decision',
    ]).describe('Type of event being recorded'),
    code: z.string().optional().describe('Stock code (bare 6-digit), if applicable'),
    name: z.string().optional().describe('Stock name in Chinese, if applicable'),
    shares: z.number().optional().describe('Share count, if applicable'),
    price: z.number().optional().describe('Price per share in CNY, if applicable'),
    reason: z.string().optional().describe('One-sentence reason or rule that fired'),
    verdict: z.string().optional().describe('Decision outcome, e.g. "BUY HIGH", "AVOID — stop triggered"'),
    approval_id: z.string().optional().describe('Approval UUID, for approval_sent/resolved events'),
    details: z.record(z.string(), z.unknown()).optional().describe('Any additional structured data'),
  }),
  func: async (input) => {
    writeAuditEntry(input as Omit<AuditEntry, 'ts'>);
    return formatToolResult({ logged: true, event: input.event, ts: new Date().toISOString() });
  },
});
