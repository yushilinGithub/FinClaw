# test_xtquant.py — connect to xtQuant and fetch account cash
# Run on the Windows machine where MiniQMT is running.
# Usage: python test_xtquant.py --account 62159998 --broker-path "D:\QMT\userdata_mini"

import argparse
import time

parser = argparse.ArgumentParser()
parser.add_argument("--account",     default="62159998", help="XtQuant account ID, e.g. 62159998")
parser.add_argument("--broker-path", default="D:\\QMT\\userdata_mini", help="MiniQMT userdata path, e.g. D:\\QMT\\userdata_mini")
args = parser.parse_args()

from xtquant.xttrader import XtQuantTrader, XtQuantTraderCallback
from xtquant.xttype import StockAccount, _XTCONST_ as xtconstant

class Cb(XtQuantTraderCallback):
    def on_disconnected(self):
        print("[WARN] disconnected")

    def on_stock_order(self, order):
        print(f"[ORDER] {order.stock_code} {order.order_volume} @ {order.price} status={order.order_status} msg={order.status_msg}")

    def on_stock_trade(self, trade):
        print(f"[TRADE] {trade.stock_code} {trade.traded_volume} @ {trade.traded_price}")

trader = XtQuantTrader(args.broker_path, session=99)
trader.register_callback(Cb())
trader.start()

account = StockAccount(args.account)
rc = trader.connect()
assert rc == 0, f"connect() returned {rc} — is MiniQMT running?"

trader.subscribe(account)
time.sleep(1)  # let subscription settle before querying

asset = trader.query_stock_asset(account)
if asset:
    print(f"=== Asset ===")
    print(f"cash         : CNY{asset.cash:,.2f}")
    print(f"market_value : CNY{asset.market_value:,.2f}")
    print(f"total_asset  : CNY{asset.total_asset:,.2f}")

positions = trader.query_stock_positions(account)
if positions:
    print(f"\n=== Positions ===")
    for p in positions:
        print(f"{p.stock_code}: {p.volume} shares (can_use: {p.can_use_volume})")

target_stock = "600362.SH"
pos = next((p for p in (positions or []) if p.stock_code == target_stock), None)
if pos is None or pos.can_use_volume == 0:
    print(f"\n[SKIP] No available shares for {target_stock}")
else:
    print(f"\nSelling {pos.can_use_volume} shares of {target_stock} at latest price...")
    order_id = trader.order_stock(
        account=account,
        stock_code=target_stock,
        order_type=xtconstant.STOCK_SELL,
        order_volume=pos.can_use_volume,
        price_type=xtconstant.LATEST_PRICE,
        price=-1,
        strategy_name="sell_all",
        order_remark="sell all 600362.SH"
    )
    print(f"Order submitted. ID: {order_id}")
    time.sleep(5)  # wait for order/trade callbacks

trader.stop()
