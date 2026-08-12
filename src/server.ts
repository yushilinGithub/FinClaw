#!/usr/bin/env bun
/**
 * FinClaw HTTP API server — exposes the Agent as a streaming SSE endpoint.
 * Frontend connects to this for real-time agent events.
 *
 * POST /api/query  { query, model?, provider? }  → text/event-stream
 * GET  /health                                   → { status: 'ok' }
 */
import { config } from 'dotenv';
import { Agent } from './agent/agent.js';
import { InMemoryChatHistory } from './utils/in-memory-chat-history.js';
import { parseFeishuEvent, sendFeishuReply, updateFeishuCard } from './gateway/channels/feishu/index.js';
import { runAgentForMessage } from './gateway/agent-runner.js';
import { getApproval, resolveApproval } from './tools/portfolio/approval-store.js';
import { updatePortfolioTool } from './tools/portfolio/portfolio-state.js';
import { ensureCache as ensureSinaOidCache } from './tools/finance/sina-oid-cache.js';

config({ quiet: true });

// Warm Sina OID cache at startup so the first stock lookup doesn't pay the
// rebuild cost (and isn't stranded if that one network attempt happens to fail).
void ensureSinaOidCache();

const PORT = Number(process.env.FINCLAW_PORT ?? 3001);

// Session store: sessionId -> conversation history
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const sessions = new Map<string, { history: InMemoryChatHistory; lastUsed: number }>();

function getOrCreateSession(sessionId: string, model?: string): InMemoryChatHistory {
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.lastUsed = Date.now();
    if (model) existing.history.setModel(model);
    return existing.history;
  }
  const history = new InMemoryChatHistory(model);
  sessions.set(sessionId, { history, lastUsed: Date.now() });
  return history;
}

// Prune stale sessions every 10 minutes
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (session.lastUsed < cutoff) sessions.delete(id);
  }
}, 10 * 60 * 1000);

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

Bun.serve({
  port: PORT,
  idleTimeout: 0, // disable timeout — SSE streams can run for minutes

  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors() });
    }

    if (url.pathname === '/health' || url.pathname === '/') {
      return Response.json({ status: 'ok' }, { headers: cors() });
    }

    if (url.pathname === '/api/query' && req.method === 'POST') {
      let body: { query?: string; model?: string; provider?: string; channel?: string; sessionId?: string; streaming_output?: boolean };
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400, headers: cors() });
      }

      const { query, model, provider, channel = 'web', sessionId, streaming_output = true } = body;
      if (!query?.trim()) {
        return Response.json({ error: 'query is required' }, { status: 400, headers: cors() });
      }

      const history = sessionId ? getOrCreateSession(sessionId, model) : undefined;

      // ── Non-streaming mode: run to completion, return plain JSON ──────────────
      if (!streaming_output) {
        // Wire req.signal through so the agent aborts when the client disconnects.
        // Without this, a dropped HTTP connection leaves the agent looping in the
        // background — we've seen ghost agents retry for 40+ minutes after the
        // caller (e.g. PowerShell, Feishu gateway) gave up.
        try {
          const agent = await Agent.create({
            model,
            modelProvider: provider,
            channel,
            signal: req.signal,
          });
          history?.saveUserQuery(query);
          let answer = '';
          for await (const event of agent.run(query, history)) {
            if (req.signal.aborted) break;
            if (event.type === 'done') answer = event.answer;
          }
          if (req.signal.aborted) {
            return new Response(null, { status: 499, headers: cors() });
          }
          if (history && answer) await history.saveAnswer(answer);
          return Response.json({ answer }, { headers: cors() });
        } catch (err) {
          if (req.signal.aborted) {
            return new Response(null, { status: 499, headers: cors() });
          }
          return Response.json(
            { error: err instanceof Error ? err.message : String(err) },
            { status: 500, headers: cors() },
          );
        }
      }

      // ── Streaming mode (default): SSE event stream ────────────────────────────
      const abort = new AbortController();

      const stream = new ReadableStream({
        async start(ctrl) {
          const send = (data: object) =>
            ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));

          try {
            const agent = await Agent.create({
              model,
              modelProvider: provider,
              channel,
              signal: abort.signal,
            });

            history?.saveUserQuery(query);

            let finalAnswer = '';
            for await (const event of agent.run(query, history)) {
              send(event);
              if (event.type === 'done') finalAnswer = event.answer;
            }

            if (history && finalAnswer) {
              await history.saveAnswer(finalAnswer);
            }
          } catch (err) {
            send({
              type: 'error',
              message: err instanceof Error ? err.message : String(err),
            });
          } finally {
            ctrl.close();
          }
        },
        cancel() {
          abort.abort();
        },
      });

      return new Response(stream, {
        headers: {
          ...cors(),
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        },
      });
    }

    // ── Feishu incoming message gateway ──────────────────────────────────────
    if (url.pathname === '/gateway/feishu' && req.method === 'POST') {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return new Response('Bad Request', { status: 400 });
      }

      const event = parseFeishuEvent(body);

      // URL verification — Feishu sends this once when you register the webhook
      if (event.type === 'challenge') {
        return Response.json({ challenge: event.challenge });
      }

      if (event.type === 'ignored') {
        return Response.json({ ok: true });
      }

      // User message — run agent asynchronously, reply when done
      const { chatId, senderId, text } = event;
      const model = process.env.DEFAULT_MODEL;
      const provider = process.env.DEFAULT_PROVIDER;

      // Acknowledge immediately — Feishu requires response within 3 seconds
      void (async () => {
        try {
          const answer = await runAgentForMessage({
            sessionKey: `feishu:${chatId}:${senderId}`,
            query: text,
            model: model ?? '',
            modelProvider: provider ?? '',
            channel: 'feishu',
          });
          if (answer) {
            await sendFeishuReply(chatId, answer);
          }
        } catch (err) {
          console.error('[Feishu gateway] agent error:', err);
          await sendFeishuReply(chatId, `抱歉，出现了错误: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();

      return Response.json({ ok: true });
    }

    // ── Feishu card action (approval buttons) ────────────────────────────────
    if (url.pathname === '/gateway/feishu/card-action' && req.method === 'POST') {
      let body: unknown;
      try { body = await req.json(); } catch { return new Response('Bad Request', { status: 400 }); }

      const b = body as Record<string, unknown>;
      const actionVal = (b['action'] as Record<string, unknown> | undefined)?.value as Record<string, string> | undefined;
      const operator = b['operator'] as Record<string, unknown> | undefined;
      const openId = (operator?.['open_id'] as string | undefined) ?? 'unknown';

      if (!actionVal?.approval_id || !actionVal?.action) {
        return Response.json({ toast: { type: 'error', content: '无效的操作' } });
      }

      const { approval_id, action } = actionVal;
      if (action !== 'approve' && action !== 'reject') {
        return Response.json({ toast: { type: 'error', content: '无效的操作类型' } });
      }

      const resolvedStatus = action === 'approve' ? 'approved' : 'rejected' as const;

      const record = getApproval(approval_id);
      if (!record) {
        return Response.json({ toast: { type: 'error', content: '审批记录不存在或已过期' } });
      }
      if (record.status !== 'pending') {
        return Response.json({ toast: { type: 'info', content: `此审批已${record.status === 'approved' ? '批准' : '处理'}` } });
      }

      const resolved = resolveApproval(approval_id, resolvedStatus, openId);
      if (!resolved) {
        return Response.json({ toast: { type: 'error', content: '处理失败，请重试' } });
      }

      if (action === 'approve') {
        // Place the order via XtQuant bridge
        void (async () => {
          try {
            const BRIDGE_URL = process.env.XTQUANT_BRIDGE_URL ?? 'http://127.0.0.1:7777';
            const isAdd = !!record.add_to_existing && record.add_to_existing > 0;
            const reasonTag = isAdd ? `add:${approval_id.slice(0, 8)}` : `approved:${approval_id.slice(0, 8)}`;

            const orderRes = await fetch(`${BRIDGE_URL}/orders`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ orders: [{
                action: 'buy',
                code: record.code,
                shares: record.shares,
                price: record.price,
                price_type: 'limit',
                reason: reasonTag,
              }] }),
              signal: AbortSignal.timeout(8000),
            });
            const orderData = await orderRes.json() as { error?: string; results?: unknown[] };
            if (orderData.error) {
              console.error(`[card-action] Order rejected by bridge: ${orderData.error}`);
              return;
            }

            if (isAdd && record.current_shares !== undefined && record.current_shares > 0) {
              // ADD path — recompute avg_cost and shares on existing position
              const { readFile } = await import('node:fs/promises');
              const { join } = await import('node:path');
              const raw = await readFile(join(process.cwd(), '.finclaw', 'portfolio.json'), 'utf-8');
              const portfolio = JSON.parse(raw) as { positions: Array<{ code: string; shares: number; avg_cost: number }> };
              const pos = portfolio.positions.find(p => p.code === record.code);
              if (!pos) {
                console.error(`[card-action] ADD failed: position ${record.code} not found in portfolio.json — skipping update`);
                return;
              }
              const newShares = pos.shares + record.shares;
              const newAvgCost = (pos.shares * pos.avg_cost + record.shares * record.price) / newShares;
              await updatePortfolioTool.invoke({
                operation: 'update_position',
                code: record.code,
                updates: {
                  shares: newShares,
                  avg_cost: Math.round(newAvgCost * 10000) / 10000,
                },
                cash_delta: -(record.shares * record.price),
              });
            } else {
              // NEW POSITION path — original behavior
              await updatePortfolioTool.invoke({
                operation: 'add_position',
                position: {
                  code: record.code,
                  name: record.name,
                  shares: record.shares,
                  avg_cost: record.price,
                  purchase_date: new Date().toISOString().slice(0, 10),
                  catalyst: record.catalyst,
                  stop_loss: record.stop_loss,
                  target: record.target,
                  sector: record.sector,
                },
                cash_delta: -(record.shares * record.price),
              });
            }
          } catch (err) {
            console.error('[card-action] Execution error:', err instanceof Error ? err.message : err);
          }
        })();
      }

      // Update the Feishu card to reflect the decision
      if (record.feishu_message_id) {
        void updateFeishuCard(record.feishu_message_id, resolvedStatus, openId).catch(() => {});
      }

      return Response.json({
        toast: { type: 'success', content: action === 'approve' ? '已批准，订单提交中' : '已拒绝' },
      });
    }

    return Response.json({ error: 'Not found' }, { status: 404, headers: cors() });
  },
});

console.log(`FinClaw API server running on http://localhost:${PORT}`);
