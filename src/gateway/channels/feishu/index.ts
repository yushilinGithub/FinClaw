/**
 * Feishu (飞书) incoming message gateway.
 *
 * Handles the POST /gateway/feishu webhook endpoint:
 *   1. URL verification challenge (Feishu sends this once when you register the endpoint)
 *   2. im.message.receive_v1 events — user sent a message in the group/chat
 *
 * Replies are sent back via the Feishu Send Message API using the app's
 * tenant access token (App ID + App Secret).
 *
 * Env vars required:
 *   FEISHU_APP_ID      — from open.feishu.cn app settings
 *   FEISHU_APP_SECRET  — from open.feishu.cn app settings
 *   FEISHU_VERIFY_TOKEN — event verification token (optional, recommended)
 *
 * The outbound webhook (send_feishu) uses FEISHU_WEBHOOK.
 * This incoming gateway uses FEISHU_APP_ID + FEISHU_APP_SECRET — separate config.
 */

const FEISHU_API = 'https://open.feishu.cn/open-apis';

// ── Access token cache ────────────────────────────────────────────────────────

let cachedToken: string | null = null;
let tokenExpiry = 0;

async function getTenantAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const appId = process.env.FEISHU_APP_ID ?? '';
  const appSecret = process.env.FEISHU_APP_SECRET ?? '';
  if (!appId || !appSecret) {
    throw new Error('FEISHU_APP_ID and FEISHU_APP_SECRET are required to send replies');
  }

  const res = await fetch(`${FEISHU_API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await res.json() as { tenant_access_token?: string; expire?: number; code?: number; msg?: string };
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`Feishu token error ${data.code}: ${data.msg}`);
  }

  cachedToken = data.tenant_access_token;
  // expire is in seconds; refresh 60s before expiry
  tokenExpiry = Date.now() + ((data.expire ?? 7200) - 60) * 1000;
  return cachedToken;
}

// ── Send reply ────────────────────────────────────────────────────────────────

export async function sendFeishuReply(chatId: string, text: string): Promise<void> {
  const token = await getTenantAccessToken();

  // Feishu message length limit ~4000 chars — split if longer
  const chunks = splitMessage(text);
  for (const chunk of chunks) {
    await fetch(`${FEISHU_API}/im/v1/messages?receive_id_type=chat_id`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: chunk }),
      }),
    });
  }
}

// ── Send interactive approval card ───────────────────────────────────────────

export interface ApprovalCardParams {
  chatId: string;
  approvalId: string;
  code: string;
  name: string;
  shares: number;
  price: number;
  stopLoss: number;
  target?: number;
  catalyst: string;
  conviction: string;
  sector?: string;
  estimatedCost: number;
  expiresInMinutes?: number;
  addToExisting?: boolean;
  currentShares?: number;
  currentAvgCost?: number;
}

export async function sendFeishuApprovalCard(params: ApprovalCardParams): Promise<string> {
  const token = await getTenantAccessToken();
  const {
    chatId, approvalId, code, name, shares, price, stopLoss, target,
    catalyst, conviction, sector, estimatedCost, expiresInMinutes = 30,
    addToExisting, currentShares, currentAvgCost,
  } = params;

  const stopPct = (((price - stopLoss) / price) * 100).toFixed(1);
  const targetLine = target ? `\n目标价: ¥${target.toFixed(2)}` : '';
  const sectorLine = sector ? `\n板块: ${sector}` : '';

  // ADD-to-existing variant: orange header, shows position-after preview
  const isAdd = addToExisting === true && currentShares !== undefined && currentShares > 0;
  const newAvgCost = isAdd && currentAvgCost !== undefined
    ? (currentShares! * currentAvgCost + shares * price) / (currentShares! + shares)
    : null;

  const card = {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: isAdd ? '➕ 加仓审批' : '📥 买入审批' },
      template: isAdd ? 'orange' : 'blue',
    },
    elements: [
      {
        tag: 'div',
        fields: isAdd
          ? [
              { is_short: true, text: { tag: 'lark_md', content: `**股票**\n${name} (${code})` } },
              { is_short: true, text: { tag: 'lark_md', content: `**加仓**\n${shares} 股 (现持 ${currentShares})` } },
              { is_short: true, text: { tag: 'lark_md', content: `**限价**\n¥${price.toFixed(2)}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**预计成本**\n¥${estimatedCost.toFixed(0)}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**新均价**\n¥${newAvgCost?.toFixed(2) ?? 'N/A'}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**止损**\n¥${stopLoss.toFixed(2)} (-${stopPct}%)${targetLine}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**总持仓后**\n${currentShares! + shares} 股${sectorLine}` } },
            ]
          : [
              { is_short: true, text: { tag: 'lark_md', content: `**股票**\n${name} (${code})` } },
              { is_short: true, text: { tag: 'lark_md', content: `**数量**\n${shares} 股` } },
              { is_short: true, text: { tag: 'lark_md', content: `**限价**\n¥${price.toFixed(2)}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**预计成本**\n¥${estimatedCost.toFixed(0)}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**止损**\n¥${stopLoss.toFixed(2)} (-${stopPct}%)${targetLine}` } },
              { is_short: true, text: { tag: 'lark_md', content: `**置信度**\n${conviction}${sectorLine}` } },
            ],
      },
      {
        tag: 'div',
        text: { tag: 'lark_md', content: `**信号**: ${catalyst}` },
      },
      { tag: 'hr' },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '✅ 批准' },
            type: 'primary',
            value: { approval_id: approvalId, action: 'approve' },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '❌ 拒绝' },
            type: 'danger',
            value: { approval_id: approvalId, action: 'reject' },
          },
        ],
      },
      {
        tag: 'note',
        elements: [{ tag: 'plain_text', content: `${expiresInMinutes} 分钟内有效 · ID: ${approvalId.slice(0, 8)}` }],
      },
    ],
  };

  const res = await fetch(`${FEISHU_API}/im/v1/messages?receive_id_type=chat_id`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    }),
  });

  const data = await res.json() as { code?: number; data?: { message_id?: string } };
  if (data.code !== 0) throw new Error(`Feishu card error ${data.code}`);
  return data.data?.message_id ?? '';
}

export async function updateFeishuCard(messageId: string, status: 'approved' | 'rejected', resolvedBy?: string): Promise<void> {
  const token = await getTenantAccessToken();
  const isApproved = status === 'approved';
  const card = {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: isApproved ? '✅ 已批准 — 订单已提交' : '❌ 已拒绝' },
      template: isApproved ? 'green' : 'red',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: isApproved
            ? `订单已提交至券商。${resolvedBy ? `\n操作人: ${resolvedBy}` : ''}`
            : `买入已取消。${resolvedBy ? `\n操作人: ${resolvedBy}` : ''}`,
        },
      },
    ],
  };

  await fetch(`${FEISHU_API}/im/v1/messages/${messageId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({ content: JSON.stringify(card), msg_type: 'interactive' }),
  });
}

function splitMessage(text: string, maxLen = 3800): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    // Try to split at a newline near the limit
    const slice = remaining.slice(0, maxLen);
    const lastNewline = slice.lastIndexOf('\n');
    const cutAt = lastNewline > maxLen * 0.7 ? lastNewline : maxLen;
    chunks.push(remaining.slice(0, cutAt));
    remaining = remaining.slice(cutAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

// ── Event types ───────────────────────────────────────────────────────────────

export interface FeishuVerifyChallenge {
  challenge: string;
  token: string;
  type: 'url_verification';
}

export interface FeishuMessageEvent {
  schema: string;
  header: {
    event_type: string;
    app_id: string;
    tenant_key: string;
  };
  event: {
    message: {
      chat_id: string;
      chat_type: 'p2p' | 'group';
      message_id: string;
      message_type: string;
      content: string;       // JSON string e.g. '{"text":"hello"}'
      mentions?: Array<{ name: string; id: { open_id: string } }>;
    };
    sender: {
      sender_id: { open_id: string; user_id?: string };
      sender_type: string;
    };
  };
}

// ── Parse incoming body ───────────────────────────────────────────────────────

export function parseFeishuEvent(body: unknown):
  | { type: 'challenge'; challenge: string }
  | { type: 'message'; chatId: string; senderId: string; text: string; chatType: 'p2p' | 'group' }
  | { type: 'ignored' }
{
  if (!body || typeof body !== 'object') return { type: 'ignored' };
  const b = body as Record<string, unknown>;

  // URL verification challenge
  if (b['type'] === 'url_verification') {
    const v = b as unknown as FeishuVerifyChallenge;
    return { type: 'challenge', challenge: v.challenge };
  }

  // Message event (schema 2.0)
  const evt = b as unknown as FeishuMessageEvent;
  if (evt.header?.event_type !== 'im.message.receive_v1') return { type: 'ignored' };

  const msg = evt.event?.message;
  if (!msg) return { type: 'ignored' };

  // Only handle text messages
  if (msg.message_type !== 'text') return { type: 'ignored' };

  let text = '';
  try {
    const parsed = JSON.parse(msg.content) as { text?: string };
    text = (parsed.text ?? '').trim();
  } catch {
    return { type: 'ignored' };
  }

  if (!text) return { type: 'ignored' };

  // In group chats, only respond when the bot is @mentioned
  if (msg.chat_type === 'group') {
    const appId = process.env.FEISHU_APP_ID ?? '';
    const mentioned = msg.mentions?.some(m => m.id.open_id === appId || m.name === 'FinClaw');
    if (!mentioned) return { type: 'ignored' };
    // Strip the @mention from the text
    text = text.replace(/@\S+/g, '').trim();
    if (!text) return { type: 'ignored' };
  }

  return {
    type: 'message',
    chatId: msg.chat_id,
    senderId: evt.event.sender.sender_id.open_id,
    text,
    chatType: msg.chat_type,
  };
}
