/**
 * Financial lessons store — persistent SQLite-backed memory for outcome-based learning.
 *
 * Stores (situation, lesson) pairs per analysis role (bull / bear / trader / pm).
 * Uses SQLite FTS5 (BM25) for retrieval — the same engine already used by MemoryDatabase,
 * so no new dependencies. Persists across sessions unlike TradingAgents' in-memory approach.
 *
 * Each analysis call to reflect_and_learn writes one lesson per role. Future debate_phase
 * and risk_debate_phase tools inject the top-N most relevant lessons into each debater's
 * context before they write their arguments, creating a compounding learning loop.
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getFinClawDir } from '../utils/paths.js';

// ── SQLite shim (mirrors MemoryDatabase) ──────────────────────────────────────

type SqliteQuery<T> = {
  all(...params: unknown[]): T[];
  get(...params: unknown[]): T | null;
  run(...params: unknown[]): void;
};

type SqliteDatabase = {
  exec(sql: string): void;
  query<T>(sql: string): SqliteQuery<T>;
  close(): void;
};

async function openSqlite(path: string): Promise<SqliteDatabase> {
  try {
    const sqlite = await import('bun:sqlite');
    const Ctor = sqlite.Database as new (p: string) => SqliteDatabase;
    return new Ctor(path);
  } catch {
    const mod = await import('better-sqlite3');
    const Database = mod.default;
    const raw = new Database(path);
    return {
      exec: (sql: string) => raw.exec(sql),
      query: <T>(sql: string): SqliteQuery<T> => {
        const stmt = raw.prepare(sql);
        return {
          all: (...params: unknown[]) => stmt.all(...params) as T[],
          get: (...params: unknown[]) => (stmt.get(...params) as T) ?? null,
          run: (...params: unknown[]) => { stmt.run(...params); },
        };
      },
      close: () => raw.close(),
    };
  }
}

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS financial_lessons (
  id            INTEGER PRIMARY KEY,
  ticker        TEXT    NOT NULL,
  company       TEXT,
  role          TEXT    NOT NULL,
  situation     TEXT    NOT NULL,
  lesson        TEXT    NOT NULL,
  verdict       TEXT,
  analysis_date TEXT    NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lessons_ticker ON financial_lessons(ticker);
CREATE INDEX IF NOT EXISTS idx_lessons_role   ON financial_lessons(role);

CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
  situation,
  lesson,
  lesson_id UNINDEXED
);
`;

// ── Types ─────────────────────────────────────────────────────────────────────

export type LessonRole = 'bull' | 'bear' | 'trader' | 'pm' | 'calibration';

export type AddLessonParams = {
  ticker: string;
  company?: string;
  role: LessonRole;
  /** Condensed market context (analyst reports summary ~300 tokens) */
  situation: string;
  /** LLM-extracted lesson text (~150 tokens) */
  lesson: string;
  /** Rating at time of analysis — Buy / Hold / Sell etc. */
  verdict?: string;
};

export type LessonResult = {
  id: number;
  ticker: string;
  company: string | null;
  role: string;
  situation: string;
  lesson: string;
  verdict: string | null;
  analysis_date: string;
  /** BM25 relevance score normalised to 0–1 */
  score: number;
};

type LessonRow = {
  id: number;
  ticker: string;
  company: string | null;
  role: string;
  situation: string;
  lesson: string;
  verdict: string | null;
  analysis_date: string;
  created_at: number;
};

type FtsRow = { lesson_id: number; rank: number };

// ── Store ─────────────────────────────────────────────────────────────────────

export class FinancialLessonsStore {
  private static instance: FinancialLessonsStore | null = null;

  static async get(): Promise<FinancialLessonsStore> {
    if (!FinancialLessonsStore.instance) {
      const path = join(getFinClawDir(), 'memory', 'lessons.sqlite');
      await mkdir(dirname(path), { recursive: true });
      const db = await openSqlite(path);
      db.exec(SCHEMA_SQL);
      FinancialLessonsStore.instance = new FinancialLessonsStore(db);
    }
    return FinancialLessonsStore.instance;
  }

  /** Reset singleton — used in tests. */
  static reset(): void {
    FinancialLessonsStore.instance?.db.close();
    FinancialLessonsStore.instance = null;
  }

  private constructor(private readonly db: SqliteDatabase) {}

  /**
   * Persist one lesson.
   * Each call to reflect_and_learn writes one entry per role.
   */
  addLesson(params: AddLessonParams): void {
    const today = new Date().toISOString().slice(0, 10);

    this.db.query(
      `INSERT INTO financial_lessons
         (ticker, company, role, situation, lesson, verdict, analysis_date, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.ticker,
      params.company ?? null,
      params.role,
      params.situation,
      params.lesson,
      params.verdict ?? null,
      today,
      Date.now(),
    );

    // Sync FTS index
    const inserted = this.db.query<{ id: number }>(
      `SELECT id FROM financial_lessons
       WHERE ticker = ? AND role = ? AND created_at = (
         SELECT MAX(created_at) FROM financial_lessons WHERE ticker = ? AND role = ?
       )`,
    ).get(params.ticker, params.role, params.ticker, params.role);

    if (inserted) {
      this.db.query(
        `INSERT INTO lessons_fts (situation, lesson, lesson_id) VALUES (?, ?, ?)`,
      ).run(params.situation, params.lesson, inserted.id);
    }
  }

  /**
   * Retrieve the top-N most relevant lessons for the current situation via BM25.
   * Called by debate_phase and risk_debate_phase before spawning each sub-agent.
   *
   * @param query   - Current situation text (analyst reports summary or research verdict)
   * @param role    - Which debater is asking ('bull' | 'bear' | 'trader' | 'pm')
   * @param maxResults - How many lessons to return (default 2)
   */
  getLessons(query: string, role: LessonRole, maxResults = 2): LessonResult[] {
    if (!query.trim()) return [];

    // Sanitise for FTS5: strip operators, build OR query over whitespace-split tokens
    const tokens = query
      .replace(/[^\w\s\u4e00-\u9fff]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 20); // cap at 20 tokens to avoid query length issues

    if (tokens.length === 0) return [];

    const ftsQuery = tokens.join(' OR ');

    const ftsRows = this.db.query<FtsRow>(
      `SELECT lesson_id, bm25(lessons_fts) AS rank
       FROM lessons_fts
       WHERE lessons_fts MATCH ?
       ORDER BY rank
       LIMIT ?`,
    ).all(ftsQuery, maxResults * 3); // fetch extra then filter by role

    if (ftsRows.length === 0) return [];

    const ids = ftsRows.map((r) => r.lesson_id);
    const idMap = new Map(ftsRows.map((r) => [r.lesson_id, r.rank]));

    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db.query<LessonRow>(
      `SELECT id, ticker, company, role, situation, lesson, verdict, analysis_date, created_at
       FROM financial_lessons
       WHERE id IN (${placeholders}) AND role = ?
       LIMIT ?`,
    ).all(...ids, role, maxResults);

    // BM25 rank is negative in SQLite FTS5 (lower = more relevant), normalise to 0–1
    const minRank = Math.min(...ftsRows.map((r) => r.rank));
    const maxRank = Math.max(...ftsRows.map((r) => r.rank));
    const range = maxRank - minRank || 1;

    return rows.map((row) => {
      const rank = idMap.get(row.id) ?? maxRank;
      const score = 1 - (rank - minRank) / range; // higher = more relevant
      return {
        id: row.id,
        ticker: row.ticker,
        company: row.company,
        role: row.role,
        situation: row.situation,
        lesson: row.lesson,
        verdict: row.verdict,
        analysis_date: row.analysis_date,
        score,
      };
    });
  }

  /**
   * Retrieve all lessons for a specific ticker, newest first.
   * Used by trading-research Phase 1 to surface prior analysis.
   */
  getLessonsByTicker(ticker: string, role?: LessonRole): LessonResult[] {
    const rows = role
      ? this.db.query<LessonRow>(
          `SELECT id, ticker, company, role, situation, lesson, verdict, analysis_date, created_at
           FROM financial_lessons
           WHERE ticker = ? AND role = ?
           ORDER BY created_at DESC
           LIMIT 10`,
        ).all(ticker, role)
      : this.db.query<LessonRow>(
          `SELECT id, ticker, company, role, situation, lesson, verdict, analysis_date, created_at
           FROM financial_lessons
           WHERE ticker = ?
           ORDER BY created_at DESC
           LIMIT 10`,
        ).all(ticker);

    return rows.map((row) => ({
      id: row.id,
      ticker: row.ticker,
      company: row.company,
      role: row.role,
      situation: row.situation,
      lesson: row.lesson,
      verdict: row.verdict,
      analysis_date: row.analysis_date,
      score: 1,
    }));
  }

  /**
   * Retrieve calibration lessons for a verdict tier (e.g. "Cautiously bearish").
   * Written by the weekly skip-review skill; read by research-desk Step 1.
   * ticker stores the verdict tier name; role = 'calibration'.
   */
  getCalibrationLessons(verdictTier: string, maxResults = 3): LessonResult[] {
    const rows = this.db.query<LessonRow>(
      `SELECT id, ticker, company, role, situation, lesson, verdict, analysis_date, created_at
       FROM financial_lessons
       WHERE role = 'calibration' AND ticker = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    ).all(verdictTier, maxResults);

    return rows.map((row) => ({
      id:            row.id,
      ticker:        row.ticker,
      company:       row.company,
      role:          row.role,
      situation:     row.situation,
      lesson:        row.lesson,
      verdict:       row.verdict,
      analysis_date: row.analysis_date,
      score:         1,
    }));
  }

  /** Total number of stored lessons. */
  count(): number {
    const row = this.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM financial_lessons').get();
    return row?.n ?? 0;
  }
}

/**
 * Format retrieved lessons for injection into a sub-agent context.
 * Returns empty string when there are no lessons (first-time analysis).
 */
export function formatLessonsForContext(lessons: LessonResult[], role: LessonRole): string {
  if (lessons.length === 0) return '';

  const lines = [
    `<past_lessons role="${role}">`,
    `The following lessons were extracted from similar past analyses. ` +
    `Incorporate them where relevant — do not simply repeat them.`,
    '',
  ];

  for (const [i, l] of lessons.entries()) {
    lines.push(`**Lesson ${i + 1}** (${l.ticker} · ${l.analysis_date} · verdict: ${l.verdict ?? 'unknown'})`);
    lines.push(l.lesson);
    lines.push('');
  }

  lines.push('</past_lessons>');
  return lines.join('\n');
}
