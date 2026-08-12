"""
FinClaw Feishu Gateway

Two responsibilities:
  1. Two-way Feishu chat — receives messages via WebSocket long-connection,
     forwards to FinClaw agent, replies back in Feishu
  2. Daily scheduler — fires portfolio phase skills at fixed CST times:
       09:31  morning check
       15:05  EOD reflection
       21:00  evening research

Usage:
    python gateway.py

Env vars (in ../.env or exported):
    FEISHU_APP_ID      — Feishu App ID, e.g. cli_a9672204bb389bda
    FEISHU_APP_SECRET  — Feishu App Secret
    FEISHU_WEBHOOK     — outbound group bot webhook (for scheduled summaries)
    FINCLAW_URL        — FinClaw server URL, default http://127.0.0.1:3001

Requirements:
    pip install lark-oapi python-dotenv
"""

import json
import logging
import os
import re
import threading
import time
import urllib.request
import urllib.error
from datetime import datetime
from pathlib import Path

# Load .env from parent directory
try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).parent.parent / ".env")
except ImportError:
    pass  # python-dotenv optional — can export vars manually

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s %(message)s",
    handlers=[
        logging.StreamHandler(),
        logging.FileHandler(Path(__file__).parent / "gateway.log", encoding="utf-8"),
    ],
)
log = logging.getLogger("feishu")

FINCLAW_URL = os.environ.get("FINCLAW_URL", "http://127.0.0.1:3001")
APP_ID      = os.environ.get("FEISHU_APP_ID", "")
APP_SECRET  = os.environ.get("FEISHU_APP_SECRET", "")

# ── Kill switch ───────────────────────────────────────────────────────────────

HALT_FILE = Path(__file__).parent.parent / ".finclaw" / "trading_halt.json"

KILL_KEYWORDS  = ["stop all", "暂停交易", "紧急停止", "停止交易", "halt trading"]
RESUME_KEYWORDS = ["resume", "恢复交易", "继续交易", "恢复"]

def is_halted() -> bool:
    try:
        data = json.loads(HALT_FILE.read_text(encoding="utf-8"))
        return bool(data.get("halted"))
    except Exception:
        return False

def set_halt(by: str = "user") -> None:
    HALT_FILE.parent.mkdir(parents=True, exist_ok=True)
    HALT_FILE.write_text(json.dumps({
        "halted": True,
        "at": datetime.now().isoformat(),
        "by": by,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    log.warning(f"[kill-switch] HALT set by {by}")

def clear_halt(by: str = "user") -> None:
    HALT_FILE.parent.mkdir(parents=True, exist_ok=True)
    HALT_FILE.write_text(json.dumps({
        "halted": False,
        "cleared_at": datetime.now().isoformat(),
        "cleared_by": by,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info(f"[kill-switch] HALT cleared by {by}")

def handle_kill_switch(text: str, sender_id: str) -> str | None:
    """Check text for kill/resume keywords. Returns reply string if handled, else None."""
    lower = text.lower().strip()
    if any(kw in lower for kw in KILL_KEYWORDS):
        set_halt(by=sender_id)
        return (
            "⛔ 交易已暂停\n\n"
            "所有定时任务和自动交易已停止。\n"
            "止损自动执行仍然有效（保护持仓）。\n\n"
            "发送「恢复交易」或「RESUME」恢复。"
        )
    if any(kw in lower for kw in RESUME_KEYWORDS):
        if not is_halted():
            return "✅ 交易未被暂停，无需恢复。"
        clear_halt(by=sender_id)
        return (
            "✅ 交易已恢复\n\n"
            "定时任务和自动交易重新启用。"
        )

# ── Call FinClaw ──────────────────────────────────────────────────────────────

_TRIVIAL_RE = re.compile(r'^[#*\-_\s]*$')

def _is_trivial(text: str) -> bool:
    """True when the agent reply has no real content (e.g. just '##').

    Skills that deliver their output via send_feishu webhook often leave a bare
    markdown-heading fragment as the conversational answer.  Suppress those so
    the user doesn't receive noise — the rich report was already sent by the skill.
    """
    s = text.strip()
    return not s or (len(s) < 30 and bool(_TRIVIAL_RE.match(s)))

def call_finclaw(query: str, session_id: str = "feishu-chat") -> str:
    """POST query to FinClaw /api/query with streaming_output=False, return final answer."""
    url = f"{FINCLAW_URL}/api/query"
    payload = json.dumps({
        "query": query,
        "sessionId": session_id,
        "streaming_output": False,
    }).encode()
    try:
        req = urllib.request.Request(
            url, data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=600) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        if "error" in data:
            log.error(f"FinClaw returned error: {data['error']}")
            return f"抱歉，出现错误: {data['error']}"
        answer = data.get("answer", "").strip()
    except urllib.error.URLError as e:
        log.error(f"Cannot reach FinClaw at {FINCLAW_URL}: {e}")
        return "抱歉，无法连接到 FinClaw 服务。请确认 bun run server 正在运行。"
    except Exception as e:
        log.error(f"FinClaw call error: {e}")
        return f"抱歉，出现错误: {e}"

    if _is_trivial(answer):
        log.info(f"[gateway] Suppressing trivial reply {answer!r} — skill delivered content via webhook")
        return ""
    return answer

# ── Feishu reply ──────────────────────────────────────────────────────────────

def feishu_reply(client, message_id: str, chat_id: str, chat_type: str, text: str) -> None:
    """Send reply back to Feishu."""
    from lark_oapi.api.im.v1 import (
        CreateMessageRequest, CreateMessageRequestBody,
        ReplyMessageRequest, ReplyMessageRequestBody,
    )
    # Split long answers (Feishu limit ~4000 chars)
    chunks = [text[i:i+3800] for i in range(0, len(text), 3800)]
    for chunk in chunks:
        content = json.dumps({"text": chunk})
        try:
            if chat_type == "p2p":
                req = (CreateMessageRequest.builder()
                       .receive_id_type("chat_id")
                       .request_body(CreateMessageRequestBody.builder()
                                     .receive_id(chat_id).msg_type("text").content(content)
                                     .build())
                       .build())
                resp = client.im.v1.message.create(req)
            else:
                req = (ReplyMessageRequest.builder()
                       .message_id(message_id)
                       .request_body(ReplyMessageRequestBody.builder()
                                     .content(content).msg_type("text")
                                     .build())
                       .build())
                resp = client.im.v1.message.reply(req)
            if not resp.success():
                log.error(f"Feishu reply failed: {resp.code} {resp.msg}")
        except Exception as e:
            log.error(f"Feishu reply error: {e}")

# ── Scheduler ─────────────────────────────────────────────────────────────────

SCHEDULE = [
    #{"hour": 20, "minute":  0, "query": "run research desk", "label": "研究台",     "days": "weekday"},
    {"hour": 19, "minute":  41, "query": "run research desk", "label": "研究台",     "days": "weekday"},
    {"hour": 21, "minute":  0, "query": "evening research",  "label": "晚间研报",   "days": "weekday"},
    {"hour":  9, "minute": 31, "query": "morning check",     "label": "早间操作",   "days": "weekday"},
    {"hour": 15, "minute":  5, "query": "EOD session",       "label": "收盘复盘",   "days": "weekday"},
    {"hour": 20, "minute":  0, "query": "skip review",       "label": "周复盘",     "days": "sunday"},
]

_fired_today: dict[str, str] = {}
_fired_lock = threading.Lock()

def _is_trading_day() -> bool:
    return datetime.now().weekday() < 5

def _is_sunday() -> bool:
    return datetime.now().weekday() == 6

def _phase_eligible_today(phase_days: str) -> bool:
    """Check if a SCHEDULE phase should fire today based on its 'days' field."""
    if phase_days == "weekday":
        return _is_trading_day()
    if phase_days == "sunday":
        return _is_sunday()
    if phase_days == "always":
        return True
    return False

def scheduler_loop() -> None:
    log.info("[scheduler] Started — weekday fires 09:31 / 15:05 / 20:00 / 21:00; Sunday fires 20:00 (skip review)")
    while True:
        try:
            now = datetime.now()
            today = now.strftime("%Y-%m-%d")
            for phase in SCHEDULE:
                if not _phase_eligible_today(phase.get("days", "weekday")):
                    continue
                # Halt check applies to weekday trading phases — skip-review still runs
                if phase.get("days") == "weekday" and is_halted():
                    continue
                if now.hour == phase["hour"] and now.minute == phase["minute"]:
                    label = phase["label"]
                    with _fired_lock:
                        if _fired_today.get(label) == today:
                            continue
                        _fired_today[label] = today
                    log.info(f"[scheduler] Firing {label}")
                    t = threading.Thread(
                        target=call_finclaw,
                        args=(phase["query"], f"scheduler-{label}"),
                        daemon=True,
                        name=f"phase-{label}",
                    )
                    t.start()
        except Exception as e:
            log.error(f"[scheduler] error: {e}")
        time.sleep(30)

# ── Feishu WebSocket gateway ──────────────────────────────────────────────────

# Watchdog: if no WS activity for this many seconds, force a fresh connection.
# The lark-oapi SDK reconnects on its own but can sit in backoff for 15–37 min.
# Spawning a new client displaces the stale one (Feishu allows one WS per app).
_WS_WATCHDOG_SECS = 600  # 10 minutes
_ws_last_alive: float = 0.0

def start_feishu_ws() -> None:
    global _ws_last_alive

    if not APP_ID or not APP_SECRET:
        log.error("FEISHU_APP_ID and FEISHU_APP_SECRET are required. Check .env")
        return

    try:
        import lark_oapi as lark
        from lark_oapi.api.im.v1 import P2ImMessageReceiveV1
    except ImportError:
        log.error("lark-oapi not installed — run: pip install lark-oapi")
        return

    lark_client = lark.Client.builder().app_id(APP_ID).app_secret(APP_SECRET).build()

    def on_message(data: P2ImMessageReceiveV1) -> None:
        global _ws_last_alive
        _ws_last_alive = time.time()
        try:
            msg = data.event.message
            if msg.message_type != "text":
                return
            text = json.loads(msg.content).get("text", "").strip()
            if not text:
                return
            # Group chat: only respond when @mentioned
            if msg.chat_type != "p2p":
                mentions = msg.mentions or []
                if not any(m.id.open_id == APP_ID or getattr(m, "name", "") == "FinClaw"
                           for m in mentions):
                    return
                text = re.sub(r"@\S+", "", text).strip()
                if not text:
                    return

            log.info(f"Message [{msg.chat_type}] {msg.chat_id}: {text[:80]}")
            sender_id = data.event.sender.sender_id.open_id

            # Kill switch — intercept before forwarding to agent
            kill_reply = handle_kill_switch(text, sender_id)
            if kill_reply is not None:
                feishu_reply(lark_client, msg.message_id, msg.chat_id, msg.chat_type, kill_reply)
                return

            def handle() -> None:
                answer = call_finclaw(text)
                if answer:
                    feishu_reply(lark_client, msg.message_id, msg.chat_id, msg.chat_type, answer)

            threading.Thread(target=handle, daemon=True, name="reply").start()

        except Exception as e:
            log.error(f"on_message error: {e}")

    def _spawn() -> None:
        """Start a fresh WS client in a daemon thread.

        Feishu only allows one WS connection per app — the new client
        displaces any stale connection still held open by the SDK's backoff loop.
        The old daemon thread will error out and die on its own.
        """
        event_handler = (
            lark.EventDispatcherHandler.builder("", "")
            .register_p2_im_message_receive_v1(on_message)
            .build()
        )
        ws = lark.ws.Client(APP_ID, APP_SECRET, event_handler=event_handler,
                            log_level=lark.LogLevel.INFO)
        threading.Thread(target=ws.start, daemon=True, name="feishu-ws").start()

    log.info(f"Connecting to Feishu WebSocket (app_id={APP_ID})...")
    _ws_last_alive = time.time()
    _spawn()

    # Watchdog loop — blocks the main thread (replaces the old ws.start() call)
    while True:
        time.sleep(60)
        age = time.time() - _ws_last_alive
        if age > _WS_WATCHDOG_SECS:
            log.warning(f"[watchdog] No WS activity for {age:.0f}s — forcing reconnect")
            _ws_last_alive = time.time()
            _spawn()

# ── Main ──────────────────────────────────────────────────────────────────────

def main() -> None:
    log.info(f"FinClaw Feishu Gateway starting")
    log.info(f"FinClaw server: {FINCLAW_URL}")
    log.info(f"App ID: {APP_ID or '(not set)'}")

    # Scheduler runs in background thread
    threading.Thread(target=scheduler_loop, daemon=True, name="scheduler").start()

    # Feishu WebSocket blocks the main thread (auto-reconnects on disconnect)
    start_feishu_ws()

if __name__ == "__main__":
    main()
