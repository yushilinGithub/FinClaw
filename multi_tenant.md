# Multi-Tenant Architecture — FinClaw at Scale

This document describes the architectural changes required to scale FinClaw from a single-user system to a 100,000+ user cloud deployment.

---

## Current Architecture Limitations

The current system is designed for a single user or single organization. All state is stored on the local filesystem under `.finclaw/`:

| Component | Current Implementation | Problem at Scale |
|---|---|---|
| `HEARTBEAT.md` | One global file | Single checklist shared by all users |
| `MEMORY.md` + `index.sqlite` | Shared global files | Memory from one user leaks into another's context |
| `sessions.json` | One file per agent | Grows to 100MB+, single write bottleneck |
| Chat history | In-process `Map` in RAM | ~100GB RAM required for 100k active sessions |
| Heartbeat runner | Single `setTimeout` loop | Only one user checked per tick |
| API response cache | Global file cache | No user isolation |
| API | No `userId` anywhere | Cannot separate tenants |
| Deployment | Single Docker container | No horizontal scaling |

---

## Target Architecture

```
                        ┌─────────────────────────────────┐
Users (WhatsApp / Web)  │           Load Balancer          │
         │              └────┬─────────────┬──────────────┘
         │                   │             │
         │            ┌──────▼──┐    ┌─────▼───┐
         │            │   API   │    │   API   │   ← horizontally scaled
         │            │ Server  │    │ Server  │
         │            └──────┬──┘    └─────┬───┘
         │                   └──────┬──────┘
         │                          │
         │             ┌────────────▼────────────┐
         │             │          Redis           │
         │             │  sessions, cache, locks  │
         │             └────────────┬────────────┘
         │                          │
         │             ┌────────────▼────────────┐
         │             │       PostgreSQL         │
         │             │  users, memory,          │
         │             │  heartbeat_configs,      │
         │             │  chat_messages           │
         │             └─────────────────────────┘
         │
         │             ┌──────────────────────────┐
         └────────────▶│   BullMQ Workers (N)     │
  Heartbeat alerts      │  one repeating job per   │
  sent via WhatsApp     │  user, isolated context  │
                        └──────────────────────────┘
```

---

## 1. Data Layer

### 1.1 PostgreSQL Schema

All per-user state moves from files into rows with a `user_id` foreign key.

```sql
-- Core identity
CREATE TABLE users (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       TEXT UNIQUE NOT NULL,       -- E.164 e.g. +15551234567
  channel     TEXT NOT NULL DEFAULT 'whatsapp',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Replaces .finclaw/HEARTBEAT.md
CREATE TABLE heartbeat_configs (
  user_id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  checklist_md     TEXT NOT NULL,
  interval_minutes INT  NOT NULL DEFAULT 30,
  active_hours     JSONB,                 -- { start, end, timezone, daysOfWeek }
  model            TEXT,
  model_provider   TEXT,
  max_iterations   INT  NOT NULL DEFAULT 6,
  enabled          BOOLEAN NOT NULL DEFAULT true,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Replaces .finclaw/MEMORY.md + index.sqlite
-- Requires pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE memory (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  embedding  VECTOR(1536),               -- OpenAI text-embedding-3-small
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON memory USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);
CREATE INDEX ON memory (user_id);

-- Replaces in-process Map<sessionKey, ChatHistory>
CREATE TABLE chat_messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('human', 'ai', 'tool')),
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON chat_messages (user_id, session_key, created_at DESC);
```

### 1.2 Redis Key Namespace

```
session:{userId}              → JSON { lastChannel, lastTo, lastAccountId }   TTL 7d
suppression:{userId}          → JSON { lastMessageText, lastMessageAt }        TTL 25h
cache:{sha256(endpoint+params)} → JSON API response                           TTL configurable
lock:agent:{userId}           → mutex to serialize concurrent messages         TTL 60s
```

API response cache is **user-agnostic** (shared by content hash) since financial data is public. Memory and session state are always namespaced by `userId`.

---

## 2. Authentication & User Context

Every inbound request must carry a user identity. The API currently has no auth at all.

### 2.1 JWT Middleware

```typescript
// src/server.ts — add to every protected route
app.use('/api', async (req, res, next) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  const payload = verifyJwt(token);          // throws on invalid/expired
  req.userId = payload.sub;                  // UUID from users table
  next();
});
```

### 2.2 WhatsApp Identity Resolution

Inbound WhatsApp messages already carry a phone number (`peerId`). Map it to a `userId` on first contact:

```typescript
async function resolveOrCreateUser(phone: string): Promise<string> {
  const existing = await db.query(
    'SELECT id FROM users WHERE phone = $1', [phone]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const result = await db.query(
    'INSERT INTO users (phone) VALUES ($1) RETURNING id', [phone]
  );
  return result.rows[0].id;
}
```

---

## 3. Memory — Per-User Isolation

### 3.1 Current (broken for multi-user)

```typescript
// MemoryManager is a singleton reading a global file
memoryManager.loadContext()        // reads .finclaw/MEMORY.md — shared by all
memoryManager.search(query)        // queries global index.sqlite
```

### 3.2 Redesigned

```typescript
class MemoryManager {
  async loadContext(userId: string): Promise<string> {
    const rows = await db.query(
      `SELECT content FROM memory
       WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [userId]
    );
    return rows.map(r => r.content).join('\n');
  }

  async search(userId: string, query: string): Promise<string[]> {
    const embedding = await embed(query);
    const rows = await db.query(
      `SELECT content FROM memory
       WHERE user_id = $1
       ORDER BY embedding <=> $2
       LIMIT 10`,
      [userId, embedding]
    );
    return rows.map(r => r.content);
  }

  async update(userId: string, content: string): Promise<void> {
    const embedding = await embed(content);
    await db.query(
      `INSERT INTO memory (user_id, content, embedding)
       VALUES ($1, $2, $3)`,
      [userId, content, embedding]
    );
  }
}
```

Every operation is scoped to `userId`. No user can read or pollute another user's memory.

---

## 4. Chat History — Redis (hot) + PostgreSQL (cold)

### 4.1 Current

```typescript
// agent-runner.ts
const sessions = new Map<string, SessionState>();  // lost on restart, grows unbounded
```

### 4.2 Redesigned

```typescript
async function loadHistory(userId: string, sessionKey: string, limit = 20) {
  // Hot path: recent turns from Redis
  const cached = await redis.get(`history:${userId}:${sessionKey}`);
  if (cached) return JSON.parse(cached);

  // Cold path: load from Postgres, cache in Redis
  const rows = await db.query(
    `SELECT role, content FROM chat_messages
     WHERE user_id = $1 AND session_key = $2
     ORDER BY created_at DESC LIMIT $3`,
    [userId, sessionKey, limit]
  );
  const history = rows.reverse();
  await redis.setex(`history:${userId}:${sessionKey}`, 300, JSON.stringify(history));
  return history;
}

async function appendMessage(userId: string, sessionKey: string, role: string, content: string) {
  await db.query(
    `INSERT INTO chat_messages (user_id, session_key, role, content)
     VALUES ($1, $2, $3, $4)`,
    [userId, sessionKey, role, content]
  );
  await redis.del(`history:${userId}:${sessionKey}`);  // invalidate cache
}
```

---

## 5. Heartbeat — BullMQ Distributed Jobs

This is the most critical redesign. The current single `setTimeout` can only serve one user per tick.

### 5.1 Current

```typescript
// runner.ts — one global timer
function startHeartbeatRunner() {
  async function tick() {
    const session = findTargetSession();  // picks ONE most-recent session
    const query = await buildHeartbeatQuery();  // reads global HEARTBEAT.md
    const answer = await runAgentForMessage(...);
    // ...
  }
  scheduleNext();  // setTimeout loop
}
```

### 5.2 Redesigned with BullMQ

```typescript
import { Queue, Worker, QueueEvents } from 'bullmq';

const heartbeatQueue = new Queue('heartbeat', { connection: redis });

// Called when user adds/updates their heartbeat checklist
async function scheduleUserHeartbeat(userId: string, intervalMinutes: number) {
  const jobId = `heartbeat:${userId}`;

  // Remove existing schedule if any
  await heartbeatQueue.removeRepeatable('check', { jobId });

  // Add new repeating job
  await heartbeatQueue.add(
    'check',
    { userId },
    {
      jobId,
      repeat: { every: intervalMinutes * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 100,
    }
  );
}

// Worker — run N instances horizontally
const worker = new Worker('heartbeat', async (job) => {
  const { userId } = job.data;

  // Load this user's config and context
  const config = await db.queryOne(
    'SELECT * FROM heartbeat_configs WHERE user_id = $1 AND enabled = true',
    [userId]
  );
  if (!config) return;

  if (!isWithinActiveHours(config.active_hours)) return;

  const session = await redis.get(`session:${userId}`);
  if (!session) return;

  // Build query from this user's checklist
  const query = buildHeartbeatQuery(config.checklist_md);

  // Run agent with this user's memory and history
  const answer = await runAgentForUser({ userId, query, config });

  // Evaluate suppression using per-user state
  const suppression = await redis.get(`suppression:${userId}`);
  const result = evaluateSuppression(answer, JSON.parse(suppression ?? 'null'));

  if (!result.shouldSuppress) {
    const { lastTo, lastAccountId } = JSON.parse(session);
    await sendMessageWhatsApp({ to: lastTo, body: result.cleanedText, accountId: lastAccountId });

    // Update per-user suppression state
    await redis.setex(`suppression:${userId}`, 25 * 3600, JSON.stringify({
      lastMessageText: result.cleanedText,
      lastMessageAt: Date.now(),
    }));
  }
}, { connection: redis, concurrency: 50 });
```

**Scaling workers**: each worker process handles `concurrency: 50` jobs in parallel. Run as many worker containers as needed — BullMQ distributes jobs automatically.

### 5.3 Heartbeat Tool Update

When the agent calls the `heartbeat` tool on behalf of a user:

```typescript
// heartbeat-tool.ts — update action now writes to DB and enqueues job
if (input.action === 'update') {
  await db.query(
    `INSERT INTO heartbeat_configs (user_id, checklist_md, interval_minutes)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET checklist_md = $2, updated_at = now()`,
    [userId, input.content, 30]
  );
  await scheduleUserHeartbeat(userId, 30);
  return `Updated heartbeat checklist (${lineCount} items).`;
}
```

---

## 6. Deployment

### 6.1 Services

```yaml
# docker-compose.yml (production)
services:
  api:
    image: finclaw-backend:latest
    replicas: 4                         # horizontal scaling
    environment:
      - DATABASE_URL=postgres://...
      - REDIS_URL=redis://...
    depends_on: [postgres, redis]

  heartbeat-worker:
    image: finclaw-backend:latest
    command: bun run src/workers/heartbeat.ts
    replicas: 8                         # scale independently from API
    environment:
      - DATABASE_URL=postgres://...
      - REDIS_URL=redis://...

  postgres:
    image: pgvector/pgvector:pg16
    volumes:
      - pgdata:/var/lib/postgresql/data
    environment:
      - POSTGRES_DB=finclaw
      - POSTGRES_PASSWORD=${PG_PASSWORD}

  redis:
    image: redis:7-alpine
    volumes:
      - redisdata:/data
    command: redis-server --appendonly yes

  frontend:
    image: finclaw-frontend:latest
    replicas: 2

  nginx:
    image: nginx:alpine
    ports: ["80:80", "443:443"]
    depends_on: [api, frontend]
```

### 6.2 Scaling Rules

| Load | API replicas | Heartbeat workers |
|---|---|---|
| Up to 10k users | 2 | 2 |
| Up to 50k users | 4 | 8 |
| Up to 100k users | 8 | 20 |
| 100k+ users | Auto-scale on CPU/queue depth | Auto-scale on queue depth |

Heartbeat workers should auto-scale based on **BullMQ queue depth** — if jobs are waiting more than 2 minutes, add workers.

---

## 7. Migration Path

Migrate incrementally without rewriting everything at once.

### Phase 1 — Add Auth + User Identity (no behavior change)
- Add JWT middleware to API
- Add `users` table, resolve `userId` from WhatsApp `peerId`
- Pass `userId` through agent context (no-op for now)

### Phase 2 — Isolate Session & Chat History
- Move `sessions.json` → Redis + `chat_messages` table
- Scope `loadHistory` / `appendMessage` by `userId`
- Drop in-process `Map`

### Phase 3 — Isolate Memory
- Migrate `MEMORY.md` → `memory` table (one row per entry)
- Scope all memory reads/writes by `userId`
- Enable pgvector for semantic search

### Phase 4 — Distribute Heartbeat
- Introduce BullMQ + Redis
- Move `HEARTBEAT.md` → `heartbeat_configs` table
- Replace `startHeartbeatRunner()` with `scheduleUserHeartbeat()`
- Deploy heartbeat workers as a separate container

### Phase 5 — Horizontal API Scaling
- Deploy multiple API replicas behind nginx
- Verify all shared state is in Redis/Postgres (no in-process state)
- Add connection pooling (PgBouncer) in front of Postgres

---

## 8. Component Responsibility Summary

| Component | Responsibility | Technology |
|---|---|---|
| API Server | Handle inbound queries, auth, route to agent | Bun + Express (replicated) |
| Heartbeat Worker | Run per-user periodic checks, send alerts | BullMQ Worker (replicated) |
| PostgreSQL | Persistent state: users, memory, messages, heartbeat configs | pgvector/pgvector:pg16 |
| Redis | Hot cache: sessions, suppression state, history cache, job queue | Redis 7 |
| nginx | TLS termination, load balancing across API replicas | nginx |
| BullMQ | Distributed job scheduling, one repeating job per user | BullMQ + Redis |
