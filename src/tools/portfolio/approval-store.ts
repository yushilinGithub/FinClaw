/**
 * Pending trade approval store — SQLite-backed.
 *
 * Lifecycle:
 *   1. Agent calls request_trade_approval → creates a 'pending' record, sends Feishu card
 *   2. User taps Approve/Reject on the card → /gateway/feishu/card-action resolves the record
 *   3. On approve: card-action handler places the order via XtQuant bridge, updates portfolio.json
 *   4. Records expire after TTL_MINUTES if not resolved
 */

import Database from 'better-sqlite3';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

const DB_PATH = join(process.cwd(), '.finclaw', 'approvals.db');

export interface PendingApproval {
  id: string;
  created_at: string;
  expires_at: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  code: string;
  name: string;
  shares: number;
  price: number;
  stop_loss: number;
  target?: number;
  catalyst: string;
  conviction: string;
  sector?: string;
  feishu_message_id?: string;
  feishu_chat_id?: string;
  resolved_at?: string;
  resolved_by?: string;
  // Add-to-existing-position support — when true, the approval represents
  // increasing an existing holding rather than opening a new position.
  // current_shares = existing share count BEFORE the add (used to recompute avg_cost on fill).
  add_to_existing?: number;  // 1 = true, 0/null = false (sqlite has no bool)
  current_shares?: number;
}

const TTL_MINUTES = 30;

let _db: InstanceType<typeof Database> | null = null;

function getDb(): InstanceType<typeof Database> {
  if (_db) return _db;
  mkdirSync(join(process.cwd(), '.finclaw'), { recursive: true });
  _db = new Database(DB_PATH);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS pending_approvals (
      id              TEXT PRIMARY KEY,
      created_at      TEXT NOT NULL,
      expires_at      TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending',
      code            TEXT NOT NULL,
      name            TEXT NOT NULL,
      shares          INTEGER NOT NULL,
      price           REAL NOT NULL,
      stop_loss       REAL NOT NULL,
      target          REAL,
      catalyst        TEXT NOT NULL,
      conviction      TEXT NOT NULL,
      sector          TEXT,
      feishu_message_id TEXT,
      feishu_chat_id  TEXT,
      resolved_at     TEXT,
      resolved_by     TEXT,
      add_to_existing INTEGER DEFAULT 0,
      current_shares  INTEGER
    );
  `);
  // Migration for existing databases — add columns if missing
  const cols = _db.prepare(`PRAGMA table_info(pending_approvals)`).all() as Array<{ name: string }>;
  const colNames = new Set(cols.map(c => c.name));
  if (!colNames.has('add_to_existing')) {
    _db.exec(`ALTER TABLE pending_approvals ADD COLUMN add_to_existing INTEGER DEFAULT 0`);
  }
  if (!colNames.has('current_shares')) {
    _db.exec(`ALTER TABLE pending_approvals ADD COLUMN current_shares INTEGER`);
  }
  return _db;
}

export function createApproval(params: {
  id: string;
  code: string;
  name: string;
  shares: number;
  price: number;
  stop_loss: number;
  target?: number;
  catalyst: string;
  conviction: string;
  sector?: string;
  feishu_chat_id?: string;
  add_to_existing?: boolean;
  current_shares?: number;
}): PendingApproval {
  const db = getDb();
  const now = new Date();
  const expires = new Date(now.getTime() + TTL_MINUTES * 60 * 1000);
  const record: PendingApproval = {
    ...params,
    created_at: now.toISOString(),
    expires_at: expires.toISOString(),
    status: 'pending',
    add_to_existing: params.add_to_existing ? 1 : 0,
    current_shares: params.current_shares,
  };
  db.prepare(`
    INSERT INTO pending_approvals
      (id, created_at, expires_at, status, code, name, shares, price, stop_loss,
       target, catalyst, conviction, sector, feishu_chat_id, add_to_existing, current_shares)
    VALUES
      (@id, @created_at, @expires_at, @status, @code, @name, @shares, @price, @stop_loss,
       @target, @catalyst, @conviction, @sector, @feishu_chat_id, @add_to_existing, @current_shares)
  `).run(record);
  return record;
}

export function setMessageId(id: string, feishu_message_id: string): void {
  getDb().prepare(
    'UPDATE pending_approvals SET feishu_message_id = ? WHERE id = ?'
  ).run(feishu_message_id, id);
}

export function getApproval(id: string): PendingApproval | undefined {
  expireStale();
  return getDb().prepare(
    'SELECT * FROM pending_approvals WHERE id = ?'
  ).get(id) as PendingApproval | undefined;
}

export function resolveApproval(
  id: string,
  status: 'approved' | 'rejected',
  resolved_by: string,
): PendingApproval | undefined {
  const db = getDb();
  const record = db.prepare(
    'SELECT * FROM pending_approvals WHERE id = ? AND status = ?'
  ).get(id, 'pending') as PendingApproval | undefined;

  if (!record) return undefined;

  db.prepare(`
    UPDATE pending_approvals
    SET status = ?, resolved_at = ?, resolved_by = ?
    WHERE id = ?
  `).run(status, new Date().toISOString(), resolved_by, id);

  return { ...record, status, resolved_at: new Date().toISOString(), resolved_by };
}

function expireStale(): void {
  getDb().prepare(
    "UPDATE pending_approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < ?"
  ).run(new Date().toISOString());
}

export function listPending(): PendingApproval[] {
  expireStale();
  return getDb().prepare(
    "SELECT * FROM pending_approvals WHERE status = 'pending' ORDER BY created_at"
  ).all() as PendingApproval[];
}
