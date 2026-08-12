/**
 * Sina Finance OID cache.
 *
 * Maps stock symbols / names to Weibo OID strings used by zhisoustock.json.
 * e.g. "sz000001" → "1022:230677sz000001"
 *
 * - Covers CN (A-shares), HK, and US markets via allstock.json
 * - 24-hour TTL with disk persistence at .finclaw/cache/sina_oid_cache.json
 * - Promise-as-mutex prevents duplicate network rebuilds on concurrent calls
 * - Supports Yahoo Finance suffixes: 9988.HK, 600519.SS, 000858.SZ, etc.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '../../utils/logger.js';
import { finclawPath } from '../../utils/paths.js';

// ── Constants ──────────────────────────────────────────────────────────────────

const ALLSTOCK_URL = 'http://i.api.card.weibo.com/page/finance/allstock.json';
const ALLSTOCK_SECRET = 'finance^&$#^65734';
const PAGE_COUNT = 200;
const MARKETS = ['cn', 'hk', 'us'] as const;
const TTL_MS = 24 * 60 * 60 * 1000;
/** After a failed/rejected network rebuild, wait this long before retrying — keeps the stale backup serving lookups in between. */
const BUILD_RETRY_INTERVAL_MS = 5 * 60 * 1000;
/** A rebuild smaller than this fraction of the existing cache is treated as partial (transient page failure) and rejected. */
const PARTIAL_BUILD_THRESHOLD = 0.8;
const CACHE_FILE = finclawPath('cache', 'sina_oid_cache.json');

// ── Types ──────────────────────────────────────────────────────────────────────

interface DiskPayload {
  savedAt: string;
  cache: Record<string, string>;
  multiCache: Record<string, string[]>;
}

interface AllstockItem {
  object_id?: string;
  code?: string;
  name?: string;
}

// ── In-memory state ────────────────────────────────────────────────────────────

let _oidCache: Record<string, string> = {};
let _multiOidCache: Record<string, string[]> = {};
let _cacheTs = 0;
let _buildPromise: Promise<void> | null = null;
let _lastBuildFailAt = 0;

// ── Token generation ───────────────────────────────────────────────────────────

/** MD5 auth token for allstock.json — matches PHP md5("{secret}_{page}_{count}_{YmdHi}") */
function generateToken(page: number, count: number): string {
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}`;
  return createHash('md5').update(`${ALLSTOCK_SECRET}_${page}_${count}_${dateStr}`).digest('hex');
}

// ── Disk persistence ───────────────────────────────────────────────────────────

function saveToDisk(): void {
  try {
    const dir = dirname(CACHE_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const payload: DiskPayload = {
      savedAt: new Date().toISOString(),
      cache: _oidCache,
      multiCache: _multiOidCache,
    };
    writeFileSync(CACHE_FILE, JSON.stringify(payload), 'utf-8');
    logger.info(`[SinaOID] Saved ${Object.keys(_oidCache).length} entries to disk`);
  } catch (e) {
    logger.warn(`[SinaOID] Disk save failed: ${e}`);
  }
}

/**
 * Load the disk cache into memory. Always populates `_oidCache` if a usable file exists,
 * even when the cache is past its TTL — a stale full cache is far more useful than nothing
 * while we attempt a network refresh.
 */
function loadFromDisk(): 'fresh' | 'stale' | 'missing' {
  try {
    if (!existsSync(CACHE_FILE)) return 'missing';
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf-8')) as DiskPayload;
    if (!parsed.savedAt || !parsed.cache) return 'missing';
    const age = Date.now() - new Date(parsed.savedAt).getTime();
    _oidCache = parsed.cache;
    _multiOidCache = parsed.multiCache ?? {};
    _cacheTs = new Date(parsed.savedAt).getTime();
    const ageHours = Math.round(age / 3600000);
    if (age >= TTL_MS) {
      logger.info(`[SinaOID] Loaded ${Object.keys(_oidCache).length} entries from disk as backup (stale, age ${ageHours}h) — will refresh from network`);
      return 'stale';
    }
    logger.info(`[SinaOID] Loaded ${Object.keys(_oidCache).length} entries from disk (age ${ageHours}h)`);
    return 'fresh';
  } catch (e) {
    logger.warn(`[SinaOID] Disk load failed: ${e}`);
    return 'missing';
  }
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────

async function fetchOnePage(market: string, page: number): Promise<AllstockItem[]> {
  const params = new URLSearchParams({
    page: String(page),
    count: String(PAGE_COUNT),
    type: market,
    token: generateToken(page, PAGE_COUNT),
  });
  try {
    const res = await fetch(`${ALLSTOCK_URL}?${params}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const body = await res.json() as { code: number; data?: { stock?: AllstockItem[] } };
    if (body.code !== 1000 && body.code !== 10000) return [];
    return body.data?.stock ?? [];
  } catch (e) {
    logger.warn(`[SinaOID] allstock.json ${market} p=${page}: ${e}`);
    return [];
  }
}

async function fetchAllPagesForMarket(market: string): Promise<AllstockItem[]> {
  const first = await fetchOnePage(market, 1);
  if (!first.length) return [];
  if (first.length < PAGE_COUNT) return first;

  // More pages exist — fetch in batches of 10 until a non-full page
  const all = [...first];
  let page = 2;
  while (true) {
    const batch = await Promise.all(
      Array.from({ length: 10 }, (_, i) => fetchOnePage(market, page + i))
    );
    let done = false;
    for (const items of batch) {
      all.push(...items);
      if (items.length < PAGE_COUNT) { done = true; break; }
    }
    if (done) break;
    page += 10;
  }
  logger.info(`[SinaOID] ${market}: ${all.length} stocks`);
  return all;
}

// ── Cache build ────────────────────────────────────────────────────────────────

async function buildOidCache(): Promise<void> {
  logger.info('[SinaOID] Building OID cache from allstock.json...');

  const newCache: Record<string, string> = {};
  const nameToOids: Record<string, string[]> = {};

  const marketResults = await Promise.all(MARKETS.map(m => fetchAllPagesForMarket(m)));

  for (let mi = 0; mi < MARKETS.length; mi++) {
    const market = MARKETS[mi];
    const items = marketResults[mi];

    for (const item of items) {
      const oid = item.object_id?.trim();
      if (!oid) continue;

      // Extract real symbol from OID suffix by finding where alpha chars begin.
      // e.g. "1022:230677sz000001" → suffix "230677sz000001" → symbol "sz000001"
      // e.g. "1022:230677BIDU"     → suffix "230677BIDU"     → symbol "BIDU"
      const oidSuffix = oid.split(':')[1] ?? '';
      const alphaIdx = oidSuffix.search(/[A-Za-z]/);
      const symbol = alphaIdx >= 0 ? oidSuffix.slice(alphaIdx) : '';

      if (symbol) {
        newCache[symbol] = oid;
        newCache[symbol.toUpperCase()] = oid;
        newCache[symbol.toLowerCase()] = oid;
        // Also index bare numeric code ("sh600519" → "600519")
        const bare = symbol.replace(/^[A-Za-z]+/, '');
        if (bare) newCache[bare] = oid;
      }

      const code = item.code?.trim();
      if (code) {
        newCache[`${market}${code}`] = oid;
        if (market === 'cn' && symbol) {
          const exch = symbol.slice(0, 2).toLowerCase();
          if (exch === 'sh' || exch === 'sz' || exch === 'bj') {
            newCache[`${exch}${code}`] = oid;
          }
        }
      }

      const name = item.name?.trim();
      if (name) {
        newCache[name] = oid;
        newCache[name.toLowerCase()] = oid;
        for (const key of [name, name.toLowerCase()]) {
          if (!nameToOids[key]) nameToOids[key] = [];
          if (!nameToOids[key].includes(oid)) nameToOids[key].push(oid);
        }
      }
    }
  }

  const newSize = Object.keys(newCache).length;
  const oldSize = Object.keys(_oidCache).length;

  if (newSize === 0) {
    _lastBuildFailAt = Date.now();
    logger.warn(`[SinaOID] Build returned 0 entries — keeping existing cache as backup (${oldSize} entries)`);
    return;
  }

  // A rebuild much smaller than the prior cache almost always means a transient page
  // failure truncated pagination. Reject it and keep the (stale) backup — a complete
  // 5-day-old cache serves lookups far better than a fresh-but-partial one.
  if (oldSize > 0 && newSize < oldSize * PARTIAL_BUILD_THRESHOLD) {
    _lastBuildFailAt = Date.now();
    logger.warn(
      `[SinaOID] Build returned ${newSize} entries (${((newSize / oldSize) * 100).toFixed(0)}% of existing ${oldSize}) — looks partial, keeping existing cache as backup`
    );
    return;
  }

  _oidCache = newCache;
  _multiOidCache = Object.fromEntries(
    Object.entries(nameToOids).filter(([, v]) => v.length > 1)
  );
  _cacheTs = Date.now();
  _lastBuildFailAt = 0;
  saveToDisk();
  logger.info(`[SinaOID] Built: ${newSize} entries, ${Object.keys(_multiOidCache).length} dual-listed`);
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Ensure the OID cache is populated and fresh.
 *
 * - Returns immediately if in-memory cache is < 24h old.
 * - On cold start: loads from disk. A fresh disk cache satisfies the call directly; a
 *   stale disk cache is still loaded in-memory as a backup so lookups keep working
 *   while the network rebuild runs.
 * - When stale or missing, triggers a full rebuild from allstock.json. After a recent
 *   failed/rejected rebuild we skip retries for BUILD_RETRY_INTERVAL_MS as long as a
 *   backup is in memory, to avoid hammering Weibo when it's flaky.
 * - Concurrent callers join the same in-flight rebuild Promise (no duplicate requests).
 */
export async function ensureCache(): Promise<void> {
  // Fast path: in-memory cache is fresh
  if (Object.keys(_oidCache).length > 0 && Date.now() - _cacheTs < TTL_MS) return;

  // If a rebuild is already running, join it
  if (_buildPromise) return _buildPromise;

  // Load whatever's on disk — even an expired cache becomes the in-memory backup
  if (Object.keys(_oidCache).length === 0) {
    const status = loadFromDisk();
    if (status === 'fresh') return;
  }

  // Recent rebuild attempt failed and we already have a backup loaded — don't thrash
  if (
    Object.keys(_oidCache).length > 0 &&
    Date.now() - _lastBuildFailAt < BUILD_RETRY_INTERVAL_MS
  ) {
    return;
  }

  // Start rebuild — store the promise so concurrent callers join it
  _buildPromise = buildOidCache().finally(() => { _buildPromise = null; });
  return _buildPromise;
}

/**
 * Normalize ticker formats into cache-canonical forms.
 * Handles Yahoo Finance / Bloomberg suffixes.
 *   9988.HK  → ["hk09988", "hk9988", "9988"]
 *   600519.SS → ["sh600519", "600519"]
 *   000858.SZ → ["sz000858", "000858"]
 *   BABA     → ["BABA"]
 */
function normalizeSymbol(query: string): string[] {
  const q = query.trim();
  const dotIdx = q.lastIndexOf('.');
  if (dotIdx < 0) return [q];

  const code = q.slice(0, dotIdx);
  const suffix = q.slice(dotIdx + 1).toUpperCase();

  if (suffix === 'HK') return [`hk${code.padStart(5, '0')}`, `hk${code}`, code];
  if (suffix === 'SS' || suffix === 'SH') return [`sh${code}`, code];
  if (suffix === 'SZ') return [`sz${code}`, code];
  if (suffix === 'BJ') return [`bj${code}`, code];
  return [code, q];
}

function lookupSingle(query: string): string | undefined {
  const q = query.trim();
  if (_oidCache[q]) return _oidCache[q];
  const ql = q.toLowerCase();
  if (_oidCache[ql]) return _oidCache[ql];
  // Partial name match (fuzzy fallback for Chinese names)
  for (const [key, oid] of Object.entries(_oidCache)) {
    if (key.includes(q) || key.toLowerCase().includes(ql)) return oid;
  }
  return undefined;
}

/**
 * Return all OIDs for a query.
 * Returns multiple OIDs for dual-listed companies (e.g. 百度 → HK + US).
 * Returns a single OID for unambiguous symbol queries.
 * Returns [] if not found.
 */
export function lookupAllOids(query: string): string[] {
  const q = query.trim();
  const ql = q.toLowerCase();

  // Check dual-listing table first
  if (_multiOidCache[q]) return _multiOidCache[q];
  if (_multiOidCache[ql]) return _multiOidCache[ql];
  for (const [key, oids] of Object.entries(_multiOidCache)) {
    if (key.includes(q) || key.toLowerCase().includes(ql)) return oids;
  }

  // Try normalized forms (Yahoo Finance suffixes etc.)
  const candidates = normalizeSymbol(q);
  if (candidates.length > 1 || candidates[0] !== q) {
    for (const c of candidates) {
      const oid = lookupSingle(c);
      if (oid) return [oid];
    }
  }

  const oid = lookupSingle(q);
  return oid ? [oid] : [];
}
