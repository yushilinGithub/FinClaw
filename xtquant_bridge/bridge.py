"""
XtQuant → FinClaw bridge  (Windows only)

Runs alongside MiniQMT on Windows. Responsibilities:
  - Real-time stop-loss monitoring via XtQuant tick subscription
  - Automatic market sell when a stop is breached
  - HTTP API on :7777 so FinClaw can query prices, positions, and place orders

Feishu chat and daily scheduling are handled separately by feishu_gateway/gateway.py
which runs on any machine alongside the FinClaw server.

Usage:
    python bridge.py                          # mock mode (no XtQuant)
    python bridge.py --account 123 --broker-path "C:\\QMT\\bin.x64"

Requirements:
    pip install flask
    (xtquant installed from MiniQMT — not on pip)
"""

import argparse
import json
import logging
import os
import threading
import time
from datetime import date, datetime
from pathlib import Path

from flask import Flask, jsonify, request

try:
    from xtquant import xtdata
    from xtquant.xttrader import XtQuantTrader, XtQuantTraderCallback
    from xtquant.xttype import StockAccount
    XTQUANT_AVAILABLE = True
except ImportError:
    XTQUANT_AVAILABLE = False
    logging.warning("xtquant not installed — running in mock mode")

# ── Config ────────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[
        logging.StreamHandler(),
        logging.FileHandler("xtquant_bridge.log", encoding="utf-8"),
    ],
)
log = logging.getLogger(__name__)

parser = argparse.ArgumentParser()
parser.add_argument("--port",        type=int, default=7777)
parser.add_argument("--portfolio",   default=".finclaw/portfolio.json")
parser.add_argument("--account",     default="62159998", help="XtQuant account ID")
parser.add_argument("--broker-path", default="D:\\QMT\\userdata_mini", help="Path to MiniQMT bin directory")
args, _ = parser.parse_known_args()

PORTFOLIO_FILE = Path(args.portfolio)
HALT_FILE      = PORTFOLIO_FILE.parent / "trading_halt.json"
USE_MOCK = not XTQUANT_AVAILABLE

# ── Kill switch ───────────────────────────────────────────────────────────────

def is_halted() -> bool:
    try:
        data = json.loads(HALT_FILE.read_text(encoding="utf-8"))
        return bool(data.get("halted"))
    except Exception:
        return False

# ── Helpers ───────────────────────────────────────────────────────────────────

def to_xt(bare: str) -> str:
    return f"{bare}.SH" if bare.startswith(("6", "5")) else f"{bare}.SZ"

def to_bare(xt: str) -> str:
    return xt.split(".")[0]

_NAME_CACHE: dict[str, str] = {}

def lookup_name(bare: str) -> str:
    """Resolve company name via xtdata.get_instrument_detail; fall back to bare code."""
    if bare in _NAME_CACHE:
        return _NAME_CACHE[bare]
    name = bare
    if XTQUANT_AVAILABLE:
        try:
            detail = xtdata.get_instrument_detail(to_xt(bare))
            if detail:
                name = detail.get("InstrumentName") or bare
        except Exception as e:
            log.debug(f"lookup_name({bare}) failed: {e}")
    _NAME_CACHE[bare] = name
    return name

def read_portfolio() -> dict:
    try:
        return json.loads(PORTFOLIO_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {"positions": [], "cash": 50000, "total_capital": 50000, "trade_history": []}

def save_portfolio(p: dict) -> None:
    PORTFOLIO_FILE.parent.mkdir(parents=True, exist_ok=True)
    p["last_updated"] = datetime.utcnow().isoformat() + "Z"
    PORTFOLIO_FILE.write_text(json.dumps(p, indent=2, ensure_ascii=False), encoding="utf-8")

COMMISSION_RATE   = 0.00015
COMMISSION_MIN    = 5
STAMP_DUTY_RATE   = 0.0005
TRANSFER_FEE_RATE = 0.00001

def sell_proceeds(code: str, shares: int, price: float) -> float:
    gross = shares * price
    commission = max(gross * COMMISSION_RATE, COMMISSION_MIN)
    stamp = gross * STAMP_DUTY_RATE
    transfer = gross * TRANSFER_FEE_RATE if code.startswith(("6", "5")) else 0
    return round(gross - commission - stamp - transfer, 2)

# ── Hard limits ───────────────────────────────────────────────────────────────

DAILY_OPEN_FILE = PORTFOLIO_FILE.parent / "daily_open.json"

# Default limits — overridden by portfolio.json risk_limits
DEFAULT_LIMITS = {
    "max_single_order_cny":  15000,
    "max_daily_loss_pct":    3,
    "min_cash_reserve_pct":  10,
    "max_position_pct":      35,
    "no_trade_windows":      [["09:30", "09:40"], ["14:50", "15:00"]],
}

def _cst_hhmm() -> str:
    """Current time in CST (UTC+8) as 'HH:MM'."""
    from datetime import timezone, timedelta
    cst = timezone(timedelta(hours=8))
    return datetime.now(cst).strftime("%H:%M")

def is_no_trade_window(limits: dict) -> bool:
    windows = limits.get("no_trade_windows", DEFAULT_LIMITS["no_trade_windows"])
    now = _cst_hhmm()
    return any(start <= now <= end for start, end in windows)

def read_daily_open() -> dict:
    try:
        data = json.loads(DAILY_OPEN_FILE.read_text(encoding="utf-8"))
        if data.get("date") == date.today().isoformat():
            return data
    except Exception:
        pass
    return {}

def maybe_record_daily_open(portfolio: dict) -> None:
    """Write today's open value once, when first called after 09:30 CST."""
    if read_daily_open():
        return  # already recorded today
    now = _cst_hhmm()
    if now < "09:30":
        return  # market not open yet
    with lock:
        prices = dict(state["prices"])
    positions_value = sum(
        p["shares"] * prices.get(p["code"], p.get("avg_cost", 0))
        for p in portfolio.get("positions", [])
    )
    cash = portfolio.get("cash", 0)
    total = round(cash + positions_value, 2)
    record = {
        "date":             date.today().isoformat(),
        "value_at_open":    total,
        "cash_at_open":     cash,
        "positions_value":  round(positions_value, 2),
    }
    try:
        DAILY_OPEN_FILE.parent.mkdir(parents=True, exist_ok=True)
        DAILY_OPEN_FILE.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
        log.info(f"[limits] Daily open snapshot recorded: ¥{total:.0f}")
    except Exception as e:
        log.error(f"[limits] Could not write daily_open.json: {e}")

def validate_order(order: dict, portfolio: dict) -> str | None:
    """Return an error string if the order violates hard limits, else None."""
    limits = {**DEFAULT_LIMITS, **portfolio.get("risk_limits", {})}
    action  = order.get("action", "buy")
    bare    = order.get("code", "")
    shares  = int(order.get("shares", 0))
    price   = float(order.get("price", 0))
    value   = shares * price
    total_capital = portfolio.get("total_capital", 50000)

    # No-trade window (applies to buys and agent-initiated sells)
    if is_no_trade_window(limits):
        return f"no_trade_window: current CST time {_cst_hhmm()} is within restricted window {limits['no_trade_windows']}"

    # Max single order size
    max_order = float(limits.get("max_single_order_cny", DEFAULT_LIMITS["max_single_order_cny"]))
    if value > max_order:
        return f"order_too_large: ¥{value:.0f} exceeds max single order ¥{max_order:.0f}"

    if action == "buy":
        cash = portfolio.get("cash", 0)

        # Cash reserve
        min_reserve_pct = float(limits.get("min_cash_reserve_pct", DEFAULT_LIMITS["min_cash_reserve_pct"]))
        min_reserve = total_capital * min_reserve_pct / 100
        if cash - value < min_reserve:
            return (
                f"cash_reserve_breach: buy ¥{value:.0f} would leave ¥{cash-value:.0f} "
                f"< required reserve ¥{min_reserve:.0f} ({min_reserve_pct:.0f}% of ¥{total_capital:.0f})"
            )

        # Max position %
        max_pos_pct = float(limits.get("max_position_pct", DEFAULT_LIMITS["max_position_pct"]))
        existing = next((p for p in portfolio.get("positions", []) if p["code"] == bare), None)
        existing_value = existing["shares"] * existing.get("avg_cost", 0) if existing else 0
        new_pos_value = existing_value + value
        if new_pos_value / total_capital * 100 > max_pos_pct:
            return (
                f"position_limit_breach: position would be ¥{new_pos_value:.0f} "
                f"({new_pos_value/total_capital*100:.1f}% > max {max_pos_pct:.0f}%)"
            )

        # Daily loss circuit breaker
        max_daily_loss = float(limits.get("max_daily_loss_pct", DEFAULT_LIMITS["max_daily_loss_pct"]))
        daily_open = read_daily_open()
        if daily_open:
            open_value = daily_open.get("value_at_open", 0)
            if open_value > 0:
                with lock:
                    prices = dict(state["prices"])
                invested = sum(
                    p["shares"] * prices.get(p["code"], p.get("avg_cost", 0))
                    for p in portfolio.get("positions", [])
                )
                current_value = portfolio.get("cash", 0) + invested
                loss_pct = (open_value - current_value) / open_value * 100
                if loss_pct >= max_daily_loss:
                    return (
                        f"daily_loss_circuit_breaker: portfolio down {loss_pct:.1f}% today "
                        f"(limit {max_daily_loss:.0f}%) — all new buys suspended"
                    )

    return None  # order passes all checks

# ── State ─────────────────────────────────────────────────────────────────────

AUDIT_FILE = PORTFOLIO_FILE.parent / "audit.jsonl"

def audit(event: str, **kwargs) -> None:
    try:
        AUDIT_FILE.parent.mkdir(parents=True, exist_ok=True)
        record = {"ts": datetime.utcnow().isoformat() + "Z", "event": event, "source": "bridge"}
        record.update({k: v for k, v in kwargs.items() if v is not None})
        with open(AUDIT_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
    except Exception:
        pass  # audit failure must never crash the main flow

state: dict = {
    "trader":             None,
    "account":            None,
    "subscribed":         set(),
    "prices":             {},      # bare_code → float
    "auto_executions":    [],      # stop-loss orders that fired today
    "target_executions":  [],      # take-profit orders that fired today
}
lock = threading.Lock()

# ── XtQuant callbacks ─────────────────────────────────────────────────────────

class Callback(XtQuantTraderCallback if XTQUANT_AVAILABLE else object):
    def on_disconnected(self):
        log.warning("XtQuant disconnected")

    def on_stock_trade(self, trade):
        bare = to_bare(trade.stock_code)
        log.info(f"Fill: {bare} ×{trade.traded_volume} @ ¥{trade.traded_price}")
        audit("order_filled", code=bare, shares=int(trade.traded_volume),
              price=float(trade.traded_price))
        p = read_portfolio()
        _apply_fill(p, bare, trade)
        save_portfolio(p)

def _apply_fill(p: dict, bare: str, trade) -> None:
    is_sell = getattr(trade, "order_type", None) == 24  # 24 = STOCK_SELL
    price   = float(trade.traded_price)
    volume  = int(trade.traded_volume)
    today   = date.today().isoformat()
    if is_sell:
        positions = p.get("positions", [])
        pos = next((x for x in positions if x["code"] == bare), None)
        if pos:
            net = sell_proceeds(bare, volume, price)
            p["cash"] = round(p.get("cash", 0) + net, 2)
            if pos["shares"] <= volume:
                p["positions"] = [x for x in positions if x["code"] != bare]
            else:
                pos["shares"] -= volume
        p.setdefault("trade_history", []).append({
            "date": today, "action": "sell", "code": bare,
            "name": next((x["name"] for x in p.get("positions", []) if x["code"] == bare), bare),
            "shares": volume, "price": price,
            "amount": round(volume * price, 2), "reason": "auto_stop_loss",
        })

# ── Stop-loss execution ───────────────────────────────────────────────────────

def check_stops(prices: dict) -> None:
    p = read_portfolio()
    for pos in p.get("positions", []):
        code  = pos["code"]
        price = prices.get(code)
        stop  = pos.get("stop_loss")
        if price is None or stop is None:
            continue
        if price <= stop:
            log.warning(f"STOP: {pos['name']} ({code}) ¥{price} ≤ stop ¥{stop}")
            audit("stop_triggered", code=code, name=pos.get("name"), price=price,
                  reason=f"price ¥{price} ≤ stop ¥{stop}")
            _execute_stop(pos, price)

def check_targets(prices: dict) -> None:
    p = read_portfolio()
    today = date.today().isoformat()
    with lock:
        already_fired = {
            r["code"] for r in state["target_executions"]
            if r.get("time", "").startswith(today)
        }
    for pos in p.get("positions", []):
        code   = pos["code"]
        price  = prices.get(code)
        target = pos.get("target")
        if price is None or target is None or code in already_fired:
            continue
        if price >= target:
            log.warning(f"TARGET: {pos['name']} ({code}) ¥{price} ≥ target ¥{target}")
            audit("target_hit", code=code, name=pos.get("name"), price=price,
                  reason=f"price ¥{price} ≥ target ¥{target}")
            _execute_target(pos, price)

def _execute_stop(pos: dict, price: float) -> None:
    bare   = pos["code"]
    shares = pos["shares"]
    if USE_MOCK:
        p   = read_portfolio()
        net = sell_proceeds(bare, shares, price)
        p["cash"] = round(p.get("cash", 0) + net, 2)
        p["positions"] = [x for x in p.get("positions", []) if x["code"] != bare]
        p.setdefault("trade_history", []).append({
            "date": date.today().isoformat(), "action": "sell",
            "code": bare, "name": pos["name"],
            "shares": shares, "price": price,
            "amount": round(shares * price, 2), "reason": "auto_stop_loss_mock",
        })
        save_portfolio(p)
        record = {"time": datetime.now().isoformat(), "code": bare, "shares": shares,
                  "price": price, "mode": "mock"}
    else:
        from xtquant.xttype import _XTCONST_ as xtconstant
        trader  = state["trader"]
        account = state["account"]
        if not trader:
            log.error("Trader not initialized")
            return
        order_id = trader.order_stock(
            account=account, stock_code=to_xt(bare),
            order_type=xtconstant.STOCK_SELL,
            order_volume=shares,
            price_type=xtconstant.LATEST_PRICE,
            price=price,
            strategy_name="stop_loss_auto",
            order_remark=f"stop={pos['stop_loss']}",
        )
        record = {"time": datetime.now().isoformat(), "code": bare,
                  "shares": shares, "price": price, "order_id": order_id}
    with lock:
        state["auto_executions"].append(record)
    log.info(f"Stop-loss order: {record}")

def _execute_target(pos: dict, price: float) -> None:
    bare   = pos["code"]
    shares = pos["shares"]
    target = pos.get("target")
    if USE_MOCK:
        p   = read_portfolio()
        net = sell_proceeds(bare, shares, price)
        p["cash"] = round(p.get("cash", 0) + net, 2)
        p["positions"] = [x for x in p.get("positions", []) if x["code"] != bare]
        p.setdefault("trade_history", []).append({
            "date": date.today().isoformat(), "action": "sell",
            "code": bare, "name": pos["name"],
            "shares": shares, "price": price,
            "amount": round(shares * price, 2), "reason": "auto_target_hit_mock",
        })
        save_portfolio(p)
        record = {"time": datetime.now().isoformat(), "code": bare, "shares": shares,
                  "price": price, "target": target, "mode": "mock"}
    else:
        from xtquant.xttype import _XTCONST_ as xtconstant
        trader  = state["trader"]
        account = state["account"]
        if not trader:
            log.error("Trader not initialized")
            return
        order_id = trader.order_stock(
            account=account, stock_code=to_xt(bare),
            order_type=xtconstant.STOCK_SELL,
            order_volume=shares,
            price_type=xtconstant.LATEST_PRICE,
            price=price,
            strategy_name="target_hit_auto",
            order_remark=f"target={target}",
        )
        record = {"time": datetime.now().isoformat(), "code": bare,
                  "shares": shares, "price": price, "target": target,
                  "order_id": order_id}
    with lock:
        state["target_executions"].append(record)
    log.info(f"Target-hit order: {record}")

# ── Trailing-stop ratchet (intraday) ──────────────────────────────────────────
# MIRROR OF src/tools/portfolio/trailing-stop.ts :: computeStopFloor()
# The TypeScript tool is the canonical source of truth. If you change tiers here,
# update trailing-stop.ts and trailing-stop.test.ts simultaneously.
# Applied continuously during trading hours so the bridge ratchets stops every 30s
# rather than waiting for the overnight evening or morning sessions.

def _stop_floor_for(pnl_pct: float, avg_cost: float, current_price: float) -> float:
    if pnl_pct < 10:
        return 0.0
    if pnl_pct < 15:
        return avg_cost * 1.02
    if pnl_pct < 25:
        return avg_cost
    if pnl_pct < 40:
        return current_price * 0.92
    return current_price * 0.90

def ratchet_stops() -> None:
    with lock:
        prices = dict(state["prices"])
    if not prices:
        return
    p = read_portfolio()
    changed = False
    for pos in p.get("positions", []):
        code         = pos["code"]
        avg_cost     = float(pos.get("avg_cost", 0))
        current_stop = float(pos.get("stop_loss", 0))
        price        = prices.get(code)
        if not price or not avg_cost or not current_stop:
            continue
        pnl_pct = (price - avg_cost) / avg_cost * 100
        floor = _stop_floor_for(pnl_pct, avg_cost, price)
        if floor <= current_stop:
            continue
        new_stop = round(max(current_stop, floor), 2)
        if new_stop > current_stop:
            pos["stop_loss"] = new_stop
            changed = True
            log.info(f"[ratchet] {pos.get('name', code)} ({code}) "
                     f"stop ¥{current_stop} → ¥{new_stop} (P&L {pnl_pct:.1f}%)")
            audit("stop_raised", code=code, name=pos.get("name"),
                  reason=f"intraday_ratchet_pnl_{pnl_pct:.1f}",
                  details={"old_stop": current_stop, "new_stop": new_stop,
                           "pnl_pct": round(pnl_pct, 2), "source_price": price})
    if changed:
        save_portfolio(p)

# ── Market watch loop ─────────────────────────────────────────────────────────

def on_tick(datas: dict) -> None:
    updates = {}
    for xt_code, tick in datas.items():
        price = tick.get("lastPrice") or tick.get("last_price") or 0
        if price > 0:
            updates[to_bare(xt_code)] = float(price)
    with lock:
        state["prices"].update(updates)
    check_stops(updates)
    check_targets(updates)

def subscribe_positions() -> None:
    if USE_MOCK:
        return
    p     = read_portfolio()
    codes = [to_xt(pos["code"]) for pos in p.get("positions", [])]
    if not codes:
        return
    with lock:
        new = set(codes) - state["subscribed"]
    if new:
        xtdata.subscribe_whole_quote(list(new), callback=on_tick)
        with lock:
            state["subscribed"].update(new)
        log.info(f"Subscribed: {new}")

def watch_loop() -> None:
    while True:
        try:
            subscribe_positions()
            ratchet_stops()
        except Exception as e:
            log.error(f"Watch loop error: {e}")
        time.sleep(30)

# ── Flask HTTP API ────────────────────────────────────────────────────────────

app = Flask(__name__)

@app.route("/status")
def status():
    today = date.today().isoformat()
    with lock:
        return jsonify({
            "ok": True, "mock": USE_MOCK,
            "subscribed": list(state["subscribed"]),
            "price_count": len(state["prices"]),
            "auto_executions_today": [
                r for r in state["auto_executions"]
                if r.get("time", "").startswith(today)
            ],
            "target_executions_today": [
                r for r in state["target_executions"]
                if r.get("time", "").startswith(today)
            ],
        })

@app.route("/prices", methods=["GET"])
def get_prices():
    with lock:
        return jsonify({"prices": dict(state["prices"])})

@app.route("/prices", methods=["POST"])
def push_prices():
    prices = request.get_json(force=True).get("prices", {})
    with lock:
        state["prices"].update(prices)
    check_stops(prices)
    check_targets(prices)
    return jsonify({"ok": True, "updated": len(prices)})

@app.route("/positions")
def get_positions():
    with lock:
        prices = dict(state["prices"])
    if USE_MOCK:
        pf = read_portfolio()
        positions = []
        for p in pf.get("positions", []):
            bare = p["code"]
            avg_cost = p.get("avg_cost", 0)
            shares = p.get("shares", 0)
            market_price = prices.get(bare) or avg_cost
            positions.append({
                "code":         bare,
                "name":         p.get("name") or lookup_name(bare),
                "volume":       shares,
                "can_use":      shares,
                "market_value": round(market_price * shares, 2),
                "market_price": market_price,
                "open_price":   avg_cost,
            })
        return jsonify({"positions": positions, "source": "mock"})
    trader  = state["trader"]
    account = state["account"]
    if not trader:
        return jsonify({"error": "not connected"}), 503
    rows = trader.query_stock_positions(account) or []
    result = []
    for p in rows:
        bare = to_bare(p.stock_code)
        market_price = prices.get(bare) or (p.market_value / p.volume if p.volume else 0)
        result.append({
            "code":         bare,
            "name":         lookup_name(bare),
            "volume":       p.volume,
            "can_use":      p.can_use_volume,
            "market_value": p.market_value,
            "market_price": round(market_price, 3),
            "open_price":   p.open_price,
        })
    return jsonify({"positions": result, "source": "xtquant"})

@app.route("/orders", methods=["POST"])
def place_orders():
    if is_halted():
        log.warning("[kill-switch] /orders blocked — trading is halted")
        return jsonify({"error": "trading_halted", "hint": "Send RESUME via Feishu to re-enable"}), 503

    portfolio = read_portfolio()
    maybe_record_daily_open(portfolio)

    orders = request.get_json(force=True).get("orders", [])
    results = []
    for o in orders:
        bare, shares, price = o["code"], int(o["shares"]), float(o.get("price", 0))
        action = o["action"]
        if shares % 100 != 0:
            results.append({"code": bare, "error": f"shares {shares} not multiple of 100"})
            continue
        limit_err = validate_order(o, portfolio)
        if limit_err:
            log.warning(f"[limits] Order rejected — {bare}: {limit_err}")
            audit("limit_rejected", code=bare, shares=shares, price=price,
                  reason=limit_err, details={"action": action})
            results.append({"code": bare, "error": limit_err, "rejected_by": "hard_limits"})
            continue
        if USE_MOCK:
            results.append({"code": bare, "status": "mock", "action": action, "shares": shares, "price": price})
            continue
        from xtquant.xttype import _XTCONST_ as xtconstant
        trader  = state["trader"]
        account = state["account"]
        if not trader:
            results.append({"code": bare, "error": "not connected"})
            continue
        order_type = xtconstant.STOCK_BUY if action == "buy" else xtconstant.STOCK_SELL
        price_type = xtconstant.FIX_PRICE if o.get("price_type") == "limit" else xtconstant.LATEST_PRICE
        oid = trader.order_stock(
            account=account, stock_code=to_xt(bare),
            order_type=order_type, order_volume=shares,
            price_type=price_type, price=price,
            strategy_name="fin-quant-ag", order_remark=o.get("reason", ""),
        )
        results.append({"code": bare, "order_id": oid, "status": "placed"})
        log.info(f"Order: {action} {bare} ×{shares} @ ¥{price} → id={oid}")
        audit("order_submitted", code=bare, shares=shares, price=price,
              reason=o.get("reason", ""), details={"action": action, "order_id": oid})
    return jsonify({"results": results})

@app.route("/cancel", methods=["POST"])
def cancel_order():
    oid = request.get_json(force=True).get("order_id")
    if not USE_MOCK and oid and state["trader"]:
        state["trader"].cancel_order_stock(state["account"], oid)
    return jsonify({"ok": True, "cancelled": oid})

@app.route("/reconcile")
def reconcile():
    """Compare portfolio.json against broker positions. Returns discrepancies."""
    portfolio = read_portfolio()
    local_positions = {p["code"]: p for p in portfolio.get("positions", [])}

    # Get broker positions
    if USE_MOCK:
        broker_positions = {p["code"]: {"shares": p["shares"]} for p in portfolio.get("positions", [])}
        broker_cash = portfolio.get("cash", 0)
        source = "mock"
    else:
        trader  = state["trader"]
        account = state["account"]
        if not trader:
            return jsonify({"error": "not connected"}), 503
        rows = trader.query_stock_positions(account) or []
        broker_positions = {to_bare(p.stock_code): {"shares": p.volume} for p in rows}
        asset = trader.query_stock_asset(account)
        broker_cash = asset.cash if asset else None
        source = "xtquant"

    discrepancies = []
    auto_corrections = []

    # Positions in local but not in broker (or share count differs)
    for code, local in list(local_positions.items()):
        broker = broker_positions.get(code)
        if broker is None:
            # Broker has 0 shares — position was closed outside FinClaw (manual sell,
            # stop triggered via another path, etc.).  Auto-remove from portfolio.json
            # so the agent sees a clean state.  The sale is already in trade_history.
            discrepancies.append({
                "type":   "missing_position",
                "code":   code,
                "name":   local.get("name", code),
                "local":  local["shares"],
                "broker": 0,
                "action": "AUTO_REMOVE — position gone from broker, removed from portfolio.json",
            })
            portfolio["positions"] = [x for x in portfolio.get("positions", []) if x["code"] != code]
            auto_corrections.append(f"{code}:removed")
            log.warning(f"[reconcile] {code} ({local.get('name', code)}) gone from broker — auto-removed from portfolio.json")
        elif broker["shares"] != local["shares"]:
            diff = broker["shares"] - local["shares"]
            if abs(diff) <= 100:
                # Minor mismatch (partial fill, rounding) — auto-correct silently
                discrepancies.append({
                    "type":   "shares_mismatch_minor",
                    "code":   code,
                    "name":   local.get("name", code),
                    "local":  local["shares"],
                    "broker": broker["shares"],
                    "diff":   diff,
                    "action": "AUTO_CORRECT — minor share difference updated to broker value",
                })
                local["shares"] = broker["shares"]
                auto_corrections.append(code)
            else:
                # Large mismatch — likely a manual trade or failed callback.
                # Alert and block new buys until manually resolved.
                discrepancies.append({
                    "type":   "shares_mismatch_major",
                    "code":   code,
                    "name":   local.get("name", code),
                    "local":  local["shares"],
                    "broker": broker["shares"],
                    "diff":   diff,
                    "action": "ALERT — large share discrepancy, new buys blocked until resolved",
                })
                log.error(f"[reconcile] LARGE MISMATCH {code}: local={local['shares']} broker={broker['shares']} diff={diff}")

    # Positions in broker but not in local
    for code, broker in broker_positions.items():
        if code not in local_positions and broker["shares"] > 0:
            discrepancies.append({
                "type":   "extra_position",
                "code":   code,
                "broker": broker["shares"],
                "local":  0,
                "action": "ALERT — broker has position not tracked in portfolio.json; add manually with stop_loss and avg_cost",
            })

    # Cash check
    cash_discrepancy = None
    if broker_cash is not None:
        local_cash = portfolio.get("cash", 0)
        diff_pct = abs(broker_cash - local_cash) / max(local_cash, 1) * 100
        if diff_pct < 1.0:
            portfolio["cash"] = round(broker_cash, 2)
            auto_corrections.append("cash")
            cash_discrepancy = {"type": "cash_mismatch_minor", "local": local_cash, "broker": broker_cash, "action": "AUTO_CORRECT"}
        else:
            cash_discrepancy = {
                "type":     "cash_mismatch_major",
                "local":    local_cash,
                "broker":   broker_cash,
                "diff_pct": round(diff_pct, 2),
                "action":   "ALERT — cash diff ≥1%, manual reconciliation required",
            }
            discrepancies.append(cash_discrepancy)

    # Save auto-corrections
    if auto_corrections:
        save_portfolio(portfolio)
        log.info(f"[reconcile] Auto-corrected: {auto_corrections}")

    blocks_trading = any(
        d["type"] in ("extra_position", "cash_mismatch_major", "shares_mismatch_major")
        for d in discrepancies
    )

    return jsonify({
        "reconciled_at":   datetime.utcnow().isoformat() + "Z",
        "source":          source,
        "clean":           len(discrepancies) == 0,
        "blocks_trading":  blocks_trading,
        "discrepancies":   discrepancies,
        "auto_corrections": auto_corrections,
        "cash_check":      cash_discrepancy,
    })

@app.route("/account")
def get_account():
    if USE_MOCK:
        p = read_portfolio()
        return jsonify({"cash": p.get("cash", 0), "total": p.get("total_capital", 50000), "source": "mock"})
    trader  = state["trader"]
    account = state["account"]
    if not trader:
        return jsonify({"error": "not connected"}), 503
    a = trader.query_stock_asset(account)
    return jsonify({"cash": a.cash, "total": a.total_asset, "market_value": a.market_value, "source": "xtquant"})

# ── Startup ───────────────────────────────────────────────────────────────────

def init_trader() -> None:
    if USE_MOCK:
        log.info("Mock mode — no XtQuant connection")
        return
    broker = args.broker_path or os.environ.get("MINIQMT_PATH", "")
    account_id = args.account or os.environ.get("XTQUANT_ACCOUNT", "")
    if not broker or not account_id:
        log.error("--broker-path and --account required for live mode")
        return
    cb = Callback()
    trader = XtQuantTrader(broker, session=1)
    trader.register_callback(cb)
    trader.start()
    account = StockAccount(account_id)
    if trader.connect() != 0:
        log.error("XtQuant connect failed")
        return
    trader.subscribe(account)
    with lock:
        state["trader"]  = trader
        state["account"] = account
    log.info(f"XtQuant connected — account: {account_id}")

def main() -> None:
    log.info(f"XtQuant Bridge starting on :{args.port} | mock={USE_MOCK}")
    init_trader()
    threading.Thread(target=watch_loop, daemon=True, name="watch").start()
    app.run(host="127.0.0.1", port=args.port, threaded=True)

if __name__ == "__main__":
    main()
