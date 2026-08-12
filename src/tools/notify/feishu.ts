/**
 * Feishu (飞书 / Lark) group bot notification tool.
 *
 * Sends messages to a Feishu group via the custom webhook bot API.
 * Setup: Feishu group → Settings → Bots → Add Bot → Custom Bot
 * Copy the webhook URL and optional signing secret into .env.
 *
 * Env vars:
 *   FEISHU_WEBHOOK  — full webhook URL (required)
 *   FEISHU_SECRET   — signing secret (optional but recommended)
 *
 * Signing: Feishu uses HMAC-SHA256(`${timestamp}\n${secret}`) → base64,
 * sent as `timestamp` + `sign` fields in the request body.
 */

import { createHmac } from 'node:crypto';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

export const SEND_FEISHU_DESCRIPTION = `
Send a message to the configured Feishu (飞书) group bot.

## When to Use
- At the end of every portfolio phase (evening research, morning execution, EOD reflection)
- When a stop-loss is triggered and requires urgent user action
- When a target price is hit (take-profit opportunity)

## Message Types
- post (default): Feishu rich-text format — title + structured content sections.
  Use for session summaries. Renders cleanly in Feishu mobile.
- text: plain text — use for single-line status messages
- alert: plain text prefixed with ⚠️, @all — use only for stop-loss emergencies

## Inputs
- type: "post" | "text" | "alert"
- title: short title shown in the card header (post only)
- content: message body as plain text or light markdown.
  For post messages, separate logical sections with blank lines —
  the tool converts them to Feishu content paragraphs.
- at_all: if true, @All members (use only for stop-loss emergencies)

## Notes
- Requires FEISHU_WEBHOOK env var. If not set, logs locally instead.
- Always call as the LAST step of a portfolio phase skill.
- Keep content under 1500 characters — Feishu may truncate longer messages.
`.trim();

function buildSign(secret: string, timestamp: number): string {
  // Feishu: HMAC-SHA256("${timestamp}\n${secret}") → base64
  return createHmac('sha256', `${timestamp}\n${secret}`)
    .update('')
    .digest('base64');
}

function textToFeishuContent(text: string): Array<Array<{ tag: string; text: string }>> {
  // Convert plain text to Feishu post content structure.
  // Each non-empty line becomes a text element in its own paragraph row.
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(line => [{ tag: 'text', text: line }]);
}

async function sendToFeishu(payload: object): Promise<{ ok: boolean; error?: string }> {
  const webhook = process.env.FEISHU_WEBHOOK ?? '';
  if (!webhook) {
    console.log('[Feishu mock]', JSON.stringify(payload, null, 2));
    return { ok: true };
  }

  const secret = process.env.FEISHU_SECRET ?? '';
  let body: Record<string, unknown> = { ...(payload as Record<string, unknown>) };

  if (secret) {
    const timestamp = Math.floor(Date.now() / 1000);
    body = { ...body, timestamp: String(timestamp), sign: buildSign(secret, timestamp) };
  }

  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json() as { code?: number; msg?: string };
    if (data.code !== 0) {
      return { ok: false, error: `Feishu error ${data.code}: ${data.msg}` };
    }
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const sendFeishuTool = new DynamicStructuredTool({
  name: 'send_feishu',
  description: 'Send a portfolio update or alert to the Feishu (飞书) group bot.',
  schema: z.object({
    type: z.enum(['post', 'text', 'alert']).default('post')
      .describe('Message format: post for session summaries, text/alert for urgent notifications'),
    title: z.string().max(50).default('FinClaw Portfolio Update')
      .describe('Card title shown in Feishu (post type only)'),
    content: z.string()
      .describe('Message body. Plain text. Separate sections with blank lines. Keep under 1500 chars.'),
    at_all: z.boolean().default(false)
      .describe('If true, @All members — use only for stop-loss emergency alerts'),
  }),
  func: async ({ type, title, content, at_all }) => {
    let payload: object;

    if (type === 'text' || type === 'alert') {
      const text = type === 'alert' ? `⚠️ ALERT\n\n${content}` : content;
      payload = {
        msg_type: 'text',
        content: { text: at_all ? `${text}\n<at user_id="all">所有人</at>` : text },
      };
    } else {
      // post — Feishu rich text format
      const contentRows = textToFeishuContent(content);
      if (at_all) {
        contentRows.push([{ tag: 'at', text: '' } as unknown as { tag: string; text: string }]);
      }
      payload = {
        msg_type: 'post',
        content: {
          post: {
            zh_cn: {
              title,
              content: contentRows,
            },
          },
        },
      };
    }

    const result = await sendToFeishu(payload);

    if (!result.ok) {
      return formatToolResult({
        sent: false,
        error: result.error,
        hint: 'Check FEISHU_WEBHOOK and FEISHU_SECRET in .env',
      });
    }

    return formatToolResult({
      sent: true,
      type,
      title,
      webhook_configured: !!process.env.FEISHU_WEBHOOK,
    });
  },
});
