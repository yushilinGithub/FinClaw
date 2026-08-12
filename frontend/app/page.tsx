"use client";

import { useState, useRef, useCallback } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Components } from "react-markdown";

const mdComponents: Components = {
  table: ({ ...props }) => (
    <div className="table-scroll">
      <table {...props} />
    </div>
  ),
};

// ─── Types ────────────────────────────────────────────────────────────────────

interface ToolItem {
  kind: "tool";
  id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "active" | "done" | "error";
  progress?: string;
  summary?: string;
  duration?: number;
  error?: string;
  result?: string;
}

interface ThinkingItem {
  kind: "thinking";
  id: string;
  text: string;
}

type StepItem = ToolItem | ThinkingItem;

interface QueryResult {
  id: string;
  query: string;
  status: "processing" | "done" | "error";
  steps: StepItem[];
  answer: string;
  streaming: boolean;
  error?: string;
  duration?: number;
  tokenUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
}

// ─── SSE stream reader ────────────────────────────────────────────────────────

async function readStream(
  res: Response,
  onEvent: (e: Record<string, unknown>) => void,
  signal: AbortSignal
) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      try { onEvent(JSON.parse(line.slice(6))); } catch { /* skip */ }
    }
  }
  reader.cancel();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDuration(ms: number) {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function fmtTool(name: string) {
  return name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function fmtArgs(args: Record<string, unknown>) {
  const entries = Object.entries(args).filter(([k]) => !k.startsWith("_"));
  if (!entries.length) return "";
  if (entries.length === 1) {
    const v = String(entries[0][1]);
    // For array args (queries), show first item
    let display = v;
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) display = parsed[0] ?? v;
    } catch { /* not JSON */ }
    return `"${display.length > 60 ? display.slice(0, 60) + "…" : display}"`;
  }
  return entries
    .map(([k, v]) => {
      const s = String(v).replace(/\n/g, "\\n");
      return `${k}=${s.length > 40 ? s.slice(0, 40) + "…" : s}`;
    })
    .join(", ");
}

function summariseResult(tool: string, result: string) {
  try {
    const p = JSON.parse(result);
    if (p?.data) {
      if (Array.isArray(p.data)) return `Received ${p.data.length} items`;
      const n = Object.keys(p.data).filter((k) => !k.startsWith("_")).length;
      if (tool === "web_search") return "Did 1 search";
      return `Received ${n} fields`;
    }
  } catch { /* ignore */ }
  // Chinese tools return plain text — count lines as proxy for result count
  const lines = result.split("--- 结果").length - 1;
  if (lines > 0) return `Found ${lines} result${lines > 1 ? "s" : ""}`;
  // For sub-agent tools (Agent / analyst_phase / debate_phase / risk_debate_phase),
  // extract the first markdown heading as a concise summary
  if (tool === "Agent" || tool === "analyst_phase" || tool === "debate_phase" || tool === "risk_debate_phase") {
    const heading = result.match(/^#{1,3}\s+(.+)/m);
    if (heading) return heading[1].trim().slice(0, 80);
    const words = result.trim().split(/\s+/).length;
    return `Report · ${words.toLocaleString()} words`;
  }
  if (result.length > 60) return result.slice(0, 60) + "…";
  return result || "Done";
}

// ─── Components ───────────────────────────────────────────────────────────────

function Spinner({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round"
      className="spin inline-block" style={{ color: "#258bff" }}>
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

// Tools whose output is a markdown report — render with ReactMarkdown
const RICH_TOOLS = new Set(["Agent", "skill", "analyst_phase", "debate_phase", "risk_debate_phase"]);

function toolLabel(item: ToolItem): string {
  if (item.tool === "Agent") return String(item.args.description || item.args.subagent_type || "Agent");
  if (item.tool === "skill") return String(item.args.skill || "skill");
  return fmtTool(item.tool);
}

function toolHint(item: ToolItem): string {
  if (item.tool === "Agent") return item.args.subagent_type ? String(item.args.subagent_type) : "";
  if (item.tool === "skill") return item.args.args ? String(item.args.args).slice(0, 40) : "";
  return fmtArgs(item.args);
}

function ToolOutput({ item }: { item: ToolItem }) {
  if (item.status === "active") {
    return <div style={{ color: "#404040", fontSize: 11, padding: "4px 0" }}>Running…</div>;
  }
  if (item.status === "error") {
    return <div style={{ color: "#f87171", fontSize: 11, padding: "4px 0" }}>{item.error}</div>;
  }
  if (!item.result) {
    return <div style={{ color: "#333", fontSize: 11, padding: "4px 0" }}>empty</div>;
  }
  let text = item.result;
  let isJson = false;
  try { text = JSON.stringify(JSON.parse(text), null, 2); isJson = true; } catch { /* keep raw */ }

  if (RICH_TOOLS.has(item.tool) && !isJson) {
    return (
      <div className="prose-finclaw overflow-y-auto" style={{ maxHeight: 400, fontSize: 12, paddingTop: 4 }}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{text}</ReactMarkdown>
      </div>
    );
  }
  return (
    <div className="overflow-y-auto" style={{
      maxHeight: 240, fontFamily: "monospace", fontSize: 11,
      whiteSpace: "pre-wrap", wordBreak: "break-all", color: "#888", paddingTop: 4,
    }}>
      {text}
    </div>
  );
}

function ToolRow({ item }: { item: ToolItem }) {
  const [expanded, setExpanded] = useState(false);
  const label = toolLabel(item);
  const hint = toolHint(item);

  return (
    <div className="py-0.5">
      <div
        className="flex items-center gap-2 text-sm cursor-pointer select-none"
        onClick={() => setExpanded((v) => !v)}
      >
        {item.status === "active"
          ? <Spinner size={11} />
          : <span style={{ color: item.status === "done" ? "#4ade80" : "#f87171", fontSize: 11 }}>
              {item.status === "done" ? "✓" : "✗"}
            </span>
        }
        <span className="font-medium" style={{ color: "#e0e0e0" }}>{label}</span>
        {hint && <span style={{ color: "#555", fontSize: 12 }}>{hint}</span>}
        {item.status === "active" && item.progress && (
          <span className="italic" style={{ color: "#505050", fontSize: 11 }}>{item.progress}</span>
        )}
        <span style={{ color: "#383838", fontSize: 9, marginLeft: "auto" }}>
          {item.status === "done" && item.duration != null && (
            <span style={{ color: "#444", fontSize: 11, marginRight: 6 }}>{fmtDuration(item.duration)}</span>
          )}
          {expanded ? "▼" : "▶"}
        </span>
      </div>
      {expanded && (
        <div className="pl-4 mt-1" style={{ borderLeft: "1px solid #222" }}>
          <ToolOutput item={item} />
        </div>
      )}
    </div>
  );
}

function ThinkingRow({ item }: { item: ThinkingItem }) {
  const short = item.text.length > 160 ? item.text.slice(0, 160) + "…" : item.text;
  return (
    <div className="text-xs py-0.5" style={{ color: "#505050", fontStyle: "italic" }}>
      {short}
    </div>
  );
}

function ResultCard({ result }: { result: QueryResult }) {
  const isProcessing = result.status === "processing";

  return (
    <div className="mb-8">
      {/* Query bubble */}
      <div className="flex justify-end mb-4">
        <div className="rounded-2xl px-5 py-2.5 text-sm max-w-2xl shadow-lg"
          style={{ background: "#2a2a2a", border: "1px solid #3a3a3a", color: "#fff" }}>
          {result.query}
        </div>
      </div>

      {/* Steps — all tools, agents, skills in one flat list */}
      {result.steps.length > 0 && (
        <div className="mb-4 px-1">
          {result.steps.map((s) =>
            s.kind === "tool"
              ? <ToolRow key={s.id} item={s} />
              : <ThinkingRow key={s.id} item={s} />
          )}
          {isProcessing && result.answer === "" && result.steps.every(s => s.kind === "thinking") && (
            <div className="flex items-center gap-2 mt-1 text-xs" style={{ color: "#404040" }}>
              <Spinner size={11} /><span>Initializing…</span>
            </div>
          )}
        </div>
      )}

      {/* Answer */}
      {result.answer && (
        <div className="rounded-xl p-6 shadow-2xl relative overflow-hidden"
          style={{ background: "#0f0f0f", border: "1px solid #222" }}>
          <div className="absolute top-0 right-0 w-64 h-64 bg-blue-600/5 blur-[100px] pointer-events-none"></div>
          <div className={`prose-finclaw relative z-10 ${result.streaming ? " cursor-blink" : ""}`}>
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{result.answer}</ReactMarkdown>
          </div>
        </div>
      )}

      {/* Error */}
      {result.error && (
        <div className="mt-3 rounded-lg p-4 text-sm flex gap-3 items-start"
          style={{ background: "#2a0a0a", border: "1px solid #5a1a1a", color: "#f87171" }}>
          <span className="text-lg">⚠️</span>
          <div className="flex-1">
            <div className="font-bold mb-1 uppercase tracking-widest text-[10px]">Error</div>
            {result.error}
          </div>
        </div>
      )}

      {/* Stats */}
      {result.status === "done" && result.duration != null && (
        <div className="mt-2 px-1 flex items-center gap-3 text-[10px] font-mono" style={{ color: "#505050" }}>
          <span>TIME:</span>
          <span style={{ color: "#707070" }}>{fmtDuration(result.duration)}</span>
          {result.tokenUsage && (
            <>
              <span>·</span>
              <span>TOKENS:</span>
              <span style={{ color: "#707070" }}>{result.tokenUsage.totalTokens.toLocaleString()}</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

const EXAMPLES = [
  "What was Apple's revenue and net income for the last 3 years?",
  "Analyze NVDA's financial health and recent earnings",
  "google在当前环境下时候可以投资",
  "NVIDIA 的股价是否被高估",
];

export default function Home() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<QueryResult[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const idRef = useRef(0);
  const sessionId = useRef(crypto.randomUUID());
  const uid = () => String(++idRef.current);
  const isRunning = results.some((r) => r.status === "processing");

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setQuery(e.target.value);
    const ta = e.target;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
  };

  const updateResult = useCallback(
    (id: string, patch: Partial<QueryResult> | ((r: QueryResult) => Partial<QueryResult>)) => {
      setResults((prev) =>
        prev.map((r) => r.id === id
          ? { ...r, ...(typeof patch === "function" ? patch(r) : patch) }
          : r)
      );
    }, []);

  const updateStep = useCallback((resultId: string, stepId: string, patch: Partial<ToolItem>) => {
    setResults((prev) =>
      prev.map((r) => r.id !== resultId ? r : {
        ...r,
        steps: r.steps.map((s) => s.id === stepId ? { ...s, ...patch } as ToolItem : s),
      })
    );
  }, []);

  const addStep = useCallback((resultId: string, step: StepItem) => {
    setResults((prev) =>
      prev.map((r) => r.id === resultId ? { ...r, steps: [...r.steps, step] } : r)
    );
  }, []);

  const handleEvent = useCallback(
    (resultId: string, startTime: number, activeTools: Map<string, string>,
      event: Record<string, unknown>) => {
      const type = event.type as string;
      // callId uniquely identifies a tool invocation; fall back to tool name for old servers
      const callId = String(event.callId ?? event.tool ?? "");
      if (type === "thinking") {
        const text = String(event.message ?? "").trim();
        if (text) addStep(resultId, { kind: "thinking", id: uid(), text });
      } else if (type === "tool_start") {
        const stepId = uid();
        activeTools.set(callId, stepId);
        addStep(resultId, {
          kind: "tool", id: stepId,
          tool: String(event.tool),
          args: (event.args as Record<string, unknown>) ?? {},
          status: "active",
        });
      } else if (type === "tool_progress") {
        const stepId = activeTools.get(callId);
        if (stepId)
          updateStep(resultId, stepId, { progress: String(event.message ?? "") });
      } else if (type === "tool_end") {
        const stepId = activeTools.get(callId);
        if (stepId) {
          const rawResult = String(event.result ?? "");
          updateStep(resultId, stepId, {
            status: "done",
            summary: summariseResult(String(event.tool), rawResult),
            result: rawResult,
            duration: Number(event.duration ?? 0),
          });
          activeTools.delete(callId);
        }
      } else if (type === "tool_error") {
        const stepId = activeTools.get(callId);
        if (stepId) {
          updateStep(resultId, stepId, {
            status: "error", error: String(event.error ?? "Unknown error"),
          });
          activeTools.delete(callId);
        }
      } else if (type === "answer_token") {
        const token = String(event.token ?? "");
        if (token) updateResult(resultId, (r) => ({ answer: r.answer + token, streaming: true }));
      } else if (type === "answer_rollback") {
        // Streamed tokens were actually pre-tool "thinking" — discard the partial answer
        const thinkingText = String(event.thinking ?? "").trim();
        updateResult(resultId, () => ({ answer: "", streaming: false }));
        if (thinkingText) addStep(resultId, { kind: "thinking", id: uid(), text: thinkingText });
      } else if (type === "done") {
        updateResult(resultId, (r) => ({
          status: "done",
          // Keep streamed answer if already built up; fall back to done.answer for non-streaming consumers
          answer: r.answer || String(event.answer ?? ""),
          streaming: false,
          duration: Date.now() - startTime,
          tokenUsage: event.tokenUsage as QueryResult["tokenUsage"],
        }));
      } else if (type === "error") {
        updateResult(resultId, {
          status: "error", streaming: false,
          error: String(event.message ?? event.content ?? "Unknown error"),
        });
      }
    },
    [addStep, updateStep, updateResult]
  );

  const handleSubmit = useCallback(async () => {
    const q = query.trim();
    if (!q || isRunning) return;

    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;

    const resultId = uid();
    const startTime = Date.now();
    const activeTools = new Map<string, string>(); // callId → stepId

    setResults((prev) => [...prev, {
      id: resultId, query: q,
      status: "processing", steps: [], answer: "", streaming: false,
    }]);
    setQuery("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    try {
      const res = await fetch("/api/finclaw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q, sessionId: sessionId.current }),
        signal: abort.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        updateResult(resultId, { status: "error", error: `HTTP ${res.status}: ${text}` });
        return;
      }
      await readStream(
        res,
        (e) => handleEvent(resultId, startTime, activeTools, e),
        abort.signal,
      );
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      updateResult(resultId, { status: "error", error: (err as Error).message });
    }
  }, [query, isRunning, handleEvent, updateResult]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSubmit(); }
  };

  const handleStop = () => {
    abortRef.current?.abort();
    setResults((prev) =>
      prev.map((r) => r.status === "processing" ? { ...r, status: "done", streaming: false } : r)
    );
  };

  return (
    <div className="flex flex-col h-screen" style={{ background: "#0d0d0d", color: "#e0e0e0" }}>
      {/* Header */}
      <header className="flex items-center justify-between px-6 py-3 shrink-0"
        style={{ borderBottom: "1px solid #1e1e1e" }}>
        <div className="flex items-center gap-3">
          <span className="text-lg font-bold" style={{ color: "#258bff" }}>FinClaw</span>
          <span className="text-xs" style={{ color: "#505050" }}>Financial Research Agent</span>
        </div>
        <span className="text-xs" style={{ color: "#404040" }}>
          financial · web · 微博 · 中文网页
        </span>
      </header>

      {/* Scroll area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4">
        <div className="max-w-3xl mx-auto">
          {results.length === 0 && (
            <div className="mt-16 text-center">
              <div className="text-4xl mb-4">📊</div>
              <h1 className="text-xl font-bold mb-2" style={{ color: "#258bff" }}>
                FinClaw — Financial Research Agent
              </h1>
              <p className="text-sm mb-8" style={{ color: "#505050" }}>
                FinClaw supports financial data, web search, and Chinese web research (微博 / 中文网页).
              </p>
              <div className="flex flex-col gap-2 max-w-lg mx-auto">
                {EXAMPLES.map((q) => (
                  <button key={q} onClick={() => setQuery(q)}
                    className="text-sm px-4 py-2 rounded-lg text-left transition-colors"
                    style={{ background: "#1a1a1a", border: "1px solid #2a2a2a", color: "#a6a6a6", cursor: "pointer" }}
                    onMouseEnter={(e) => {
                      const b = e.currentTarget;
                      b.style.borderColor = "#258bff44"; b.style.color = "#e0e0e0";
                    }}
                    onMouseLeave={(e) => {
                      const b = e.currentTarget;
                      b.style.borderColor = "#2a2a2a"; b.style.color = "#a6a6a6";
                    }}>
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}
          {results.map((r) => <ResultCard key={r.id} result={r} />)}
        </div>
      </div>

      {/* Input bar */}
      <div className="shrink-0 px-4 pb-4 pt-2"
        style={{ borderTop: "1px solid #1e1e1e", background: "#0d0d0d" }}>
        <div className="max-w-3xl mx-auto">
          <div className="flex items-end gap-2 rounded-xl p-3"
            style={{ background: "#1a1a1a", border: "1px solid #303030" }}>
            <textarea ref={textareaRef} value={query} onChange={handleInput}
              onKeyDown={handleKeyDown} rows={1}
              placeholder="Ask about financials, markets, or research in Chinese…"
              className="flex-1 resize-none bg-transparent outline-none text-sm"
              style={{
                color: "#e0e0e0", caretColor: "#258bff",
                maxHeight: "200px", overflowY: "auto", lineHeight: "1.6",
                fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
              }} />
            {isRunning ? (
              <button onClick={handleStop} className="shrink-0 rounded-lg px-3 py-1.5 text-xs"
                style={{ background: "#2a1a1a", border: "1px solid #5a1a1a", color: "#f87171", cursor: "pointer" }}>
                ■ Stop
              </button>
            ) : (
              <button onClick={handleSubmit} disabled={!query.trim()}
                className="shrink-0 rounded-lg px-3 py-1.5 text-xs"
                style={{
                  background: query.trim() ? "#258bff" : "#1a2a3a",
                  color: query.trim() ? "#fff" : "#406080",
                  cursor: query.trim() ? "pointer" : "not-allowed", border: "none",
                }}>
                ↑ Send
              </button>
            )}
          </div>
          <p className="mt-1.5 text-xs text-center" style={{ color: "#404040" }}>
            Enter to send · Shift+Enter for newline
          </p>
        </div>
      </div>
    </div>
  );
}
