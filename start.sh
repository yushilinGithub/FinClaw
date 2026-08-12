#!/bin/bash
# FinClaw startup script — runs on Mac
# Starts FinClaw server + Feishu gateway together
#
# XtQuant bridge runs separately on Windows:
#   cd xtquant_bridge && python bridge.py --account <id> --broker-path <path>

set -e
cd "$(dirname "$0")"

# ── Check .env ────────────────────────────────────────────────────────────────
if [ ! -f .env ]; then
  echo "ERROR: .env not found. Copy env.example to .env and add your keys."
  exit 1
fi

# ── Install Feishu gateway deps if needed ─────────────────────────────────────
if ! python3 -c "import lark_oapi" 2>/dev/null; then
  echo "Installing Feishu gateway dependencies..."
  pip3 install -r feishu_gateway/requirements.txt -q
fi

# ── Start FinClaw server ──────────────────────────────────────────────────────
echo "Starting FinClaw server on :3001..."
bun run server &
FINCLAW_PID=$!

# Wait for server to be ready
for i in {1..10}; do
  if curl -sf http://localhost:3001/health > /dev/null 2>&1; then
    echo "FinClaw server ready."
    break
  fi
  sleep 1
done

# ── Start Feishu gateway ──────────────────────────────────────────────────────
echo "Starting Feishu gateway..."
python3 feishu_gateway/gateway.py &
FEISHU_PID=$!

echo ""
echo "  FinClaw server  PID $FINCLAW_PID  → http://localhost:3001"
echo "  Feishu gateway  PID $FEISHU_PID"
echo ""
echo "Send a message to the FinClaw bot in Feishu to start chatting."
echo "Scheduled phases: 09:31 / 15:05 / 21:00 CST on weekdays."
echo ""
echo "Press Ctrl+C to stop both processes."

# Keep both alive — if either exits, kill the other
wait_for_exit() {
  wait -n 2>/dev/null || wait
  echo "A process exited. Shutting down..."
  kill $FINCLAW_PID $FEISHU_PID 2>/dev/null
}

trap 'echo "Stopping..."; kill $FINCLAW_PID $FEISHU_PID 2>/dev/null; exit 0' INT TERM
wait_for_exit
