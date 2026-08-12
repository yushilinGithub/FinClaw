"""
CNINFO (巨潮资讯网) API Test Script
====================================
Tests all discovered endpoints before building the TypeScript tool.

Endpoints under test:
  1. Stock list (code → orgId mapping)       szse_stock.json / sse_stock.json
  2. Company name/code search                /new/information/topSearch/query
  3. Announcement query with categories      /new/hisAnnouncement/query
  4. PDF URL construction + reachability     static.cninfo.com.cn
  5. webapi structured data (industry)       webapi.cninfo.com.cn/api/stock/p_public0004

Run:
    python test_cninfo.py
    python test_cninfo.py 600519          # test with Moutai
    python test_cninfo.py 000002 sz       # Vanke on Shenzhen exchange
"""

import sys
import json
import time
import requests

# ── Headers ────────────────────────────────────────────────────────────────────

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/notice",
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Origin": "http://www.cninfo.com.cn",
}

# ── Announcement category codes ─────────────────────────────────────────────────

CATEGORIES = {
    "annual_report":       "category_ndbg_szsh;",    # 年度报告
    "semi_annual_report":  "category_bndbg_szsh;",   # 半年度报告
    "q1_q3_report":        "category_yjdbg_szsh;",   # 一季度/三季度报告
    "shareholder_change":  "category_gqbd_szsh;",    # 股权变动
    "exec_change":         "category_gsbgg_szsh;",   # 高管变动
    "dividend":            "category_fhpg_szsh;",    # 分红配股
    "ma_restructure":      "category_scgkfstz_szsh;",# 重大资产重组
    "pledge":              "category_zdbgg_szsh;",   # 股权质押
}

# ── Helpers ─────────────────────────────────────────────────────────────────────

def sep(title: str):
    print(f"\n{'─' * 60}")
    print(f"  {title}")
    print('─' * 60)

def ok(msg): print(f"  ✓ {msg}")
def fail(msg): print(f"  ✗ {msg}")
def info(msg): print(f"    {msg}")

def ms_to_date(ms) -> str:
    if not ms:
        return "Unknown"
    return time.strftime("%Y-%m-%d", time.localtime(int(ms) / 1000))

# ── Test 1: Stock List (code → orgId) ──────────────────────────────────────────

def test_stock_list(code: str, exchange: str) -> dict | None:
    sep("Test 1 — Stock List (code → orgId mapping)")

    # CNINFO splits Shenzhen and Shanghai into separate JSON files
    urls = {
        "sz": "http://www.cninfo.com.cn/new/data/szse_stock.json",
        "sh": "http://www.cninfo.com.cn/new/data/sse_stock.json",
        "bj": "http://www.cninfo.com.cn/new/data/bjse_stock.json",
    }

    # If exchange not specified, try both sz and sh
    candidates = [exchange] if exchange else ["sz", "sh", "bj"]
    found = None

    for exch in candidates:
        url = urls.get(exch)
        if not url:
            continue
        try:
            r = requests.get(url, headers=HEADERS, timeout=10)
            r.raise_for_status()
            stocks = r.json().get("stockList", [])
            ok(f"Fetched {len(stocks)} stocks from {exch.upper()} list")

            match = next((s for s in stocks if s["code"] == code), None)
            if match:
                found = {**match, "exchange": exch}
                ok(f"Found: {match['zwjc']} ({code}) orgId={match['orgId']} exchange={exch}")
                break
            else:
                info(f"Code {code} not found in {exch.upper()} list")
        except Exception as e:
            fail(f"{exch.upper()} stock list fetch error: {e}")

    if not found:
        fail(f"Could not find stock {code} in any exchange list")

    return found

# ── Test 2: Company Search ──────────────────────────────────────────────────────

def test_company_search(query: str):
    sep("Test 2 — Company Name / Code Search")
    url = "http://www.cninfo.com.cn/new/information/topSearch/query"
    try:
        r = requests.post(url, headers=HEADERS, data={"keyWord": query, "maxNum": 10}, timeout=10)
        r.raise_for_status()
        results = r.json()
        ok(f"Search for '{query}' returned {len(results)} results:")
        for item in results[:5]:
            info(f"  {item.get('code','?')} | {item.get('zwjc','?')} | orgId={item.get('orgId','?')} | plate={item.get('plate','?')}")
    except Exception as e:
        fail(f"Company search failed: {e}")

# ── Test 3: Announcement Query ──────────────────────────────────────────────────

def test_announcements(stock_info: dict, category_key: str = "", days_back: int = 90) -> list:
    label = category_key if category_key else "all categories"
    sep(f"Test 3 — Announcement Query ({label})")

    code    = stock_info["code"]
    org_id  = stock_info["orgId"]
    exch    = stock_info["exchange"]

    # column must match the exchange
    column_map = {"sz": "szse", "sh": "sse", "bj": "bjse"}
    column = column_map.get(exch, "szse")

    # Build date range
    end_ts   = time.time()
    start_ts = end_ts - days_back * 86400
    def ts_to_date(ts): return time.strftime("%Y-%m-%d", time.localtime(ts))
    se_date  = f"{ts_to_date(start_ts)}~{ts_to_date(end_ts)}"

    category_code = CATEGORIES.get(category_key, "")

    payload = {
        "pageNum":   1,
        "pageSize":  10,
        "column":    column,
        "tabName":   "fulltext",
        "plate":     "",
        "stock":     f"{code},{org_id}",
        "searchkey": "",
        "secid":     "",
        "category":  category_code,
        "trade":     "",
        "seDate":    se_date,
        "sortName":  "",
        "sortType":  "",
        "isHLtitle": "true",
    }

    url = "http://www.cninfo.com.cn/new/hisAnnouncement/query"
    announcements = []
    try:
        r = requests.post(url, headers=HEADERS, data=payload, timeout=15)
        r.raise_for_status()
        data = r.json()
        announcements = data.get("announcements") or []
        total = data.get("totalAnnouncement", 0)
        ok(f"Total filings ({se_date}): {total}  |  Showing top {len(announcements)}")

        for idx, item in enumerate(announcements, 1):
            title = (item.get("announcementTitle") or "").replace("<em>", "").replace("</em>", "")
            date  = ms_to_date(item.get("announcementTime"))
            url_  = item.get("adjunctUrl", "")
            types = ", ".join(item.get("announcementType", "").split(";") if item.get("announcementType") else [])
            info(f"{idx:2}. [{date}] {title}")
            if types:
                info(f"        type: {types}")
            if url_:
                info(f"        pdf:  http://static.cninfo.com.cn/{url_}")

    except Exception as e:
        fail(f"Announcement query failed: {e}")

    return announcements

# ── Test 4: PDF Reachability ────────────────────────────────────────────────────

def test_pdf_url(announcements: list):
    sep("Test 4 — PDF URL Reachability")
    if not announcements:
        info("No announcements from Test 3 to check.")
        return

    for item in announcements[:3]:
        adj = item.get("adjunctUrl", "")
        if not adj:
            continue
        pdf_url = f"http://static.cninfo.com.cn/{adj}"
        try:
            head = requests.head(pdf_url, headers=HEADERS, timeout=10, allow_redirects=True)
            size = head.headers.get("Content-Length", "?")
            ct   = head.headers.get("Content-Type", "?")
            if head.status_code == 200:
                ok(f"HTTP 200  size={size}B  type={ct}")
                info(f"  {pdf_url}")
            else:
                fail(f"HTTP {head.status_code}  {pdf_url}")
        except Exception as e:
            fail(f"HEAD request failed: {e}  url={pdf_url}")

# ── Test 5: webapi Structured Data ─────────────────────────────────────────────

def test_webapi_industry(org_id: str):
    sep("Test 5 — webapi.cninfo.com.cn Structured Data (Industry Classification)")
    url = f"http://webapi.cninfo.com.cn/api/stock/p_public0004"
    params = {"orgid": org_id}
    try:
        r = requests.get(url, headers={**HEADERS, "Referer": "http://webapi.cninfo.com.cn/"}, params=params, timeout=10)
        r.raise_for_status()
        data = r.json()
        ok(f"webapi response received (status {r.status_code})")
        info(json.dumps(data, ensure_ascii=False, indent=2)[:800])
    except Exception as e:
        fail(f"webapi request failed: {e}")
        info("Note: webapi.cninfo.com.cn may require a registered API token for structured data.")

# ── Test 6: Multiple Category Sweep ────────────────────────────────────────────

def test_category_sweep(stock_info: dict):
    sep("Test 6 — Category Sweep (last 365 days)")
    code   = stock_info["code"]
    org_id = stock_info["orgId"]
    exch   = stock_info["exchange"]
    column_map = {"sz": "szse", "sh": "sse", "bj": "bjse"}
    column = column_map.get(exch, "szse")

    end_ts   = time.time()
    start_ts = end_ts - 365 * 86400
    def ts_to_date(ts): return time.strftime("%Y-%m-%d", time.localtime(ts))
    se_date  = f"{ts_to_date(start_ts)}~{ts_to_date(end_ts)}"

    url = "http://www.cninfo.com.cn/new/hisAnnouncement/query"
    results = {}

    for cat_key, cat_code in CATEGORIES.items():
        payload = {
            "pageNum": 1, "pageSize": 1,
            "column": column, "tabName": "fulltext",
            "plate": "", "stock": f"{code},{org_id}",
            "searchkey": "", "secid": "",
            "category": cat_code,
            "trade": "", "seDate": se_date,
            "sortName": "", "sortType": "",
            "isHLtitle": "true",
        }
        try:
            r = requests.post(url, headers=HEADERS, data=payload, timeout=10)
            r.raise_for_status()
            total = r.json().get("totalAnnouncement", 0)
            results[cat_key] = total
        except Exception as e:
            results[cat_key] = f"ERROR: {e}"
        time.sleep(0.3)  # polite rate limiting

    ok("Filing counts per category (last 365 days):")
    for cat, count in results.items():
        bar = "█" * min(int(count) if isinstance(count, int) else 0, 20)
        info(f"  {cat:<22} {str(count):>5}  {bar}")

# ── Main ─────────────────────────────────────────────────────────────────────────

def main():
    code     = sys.argv[1] if len(sys.argv) > 1 else "000001"  # default: 平安银行
    exchange = sys.argv[2] if len(sys.argv) > 2 else ""

    print(f"\n{'═' * 60}")
    print(f"  CNINFO API Probe — Stock: {code}")
    print(f"{'═' * 60}")

    # 1. Resolve orgId
    stock_info = test_stock_list(code, exchange)
    if not stock_info:
        print("\nCannot continue without orgId. Exiting.")
        return

    time.sleep(0.5)

    # 2. Company search
    test_company_search(code)
    time.sleep(0.5)

    # 3. Recent announcements (all categories)
    announcements = test_announcements(stock_info, category_key="", days_back=90)
    time.sleep(0.5)

    # 4. PDF reachability
    test_pdf_url(announcements)
    time.sleep(0.5)

    # 5. webapi structured data
    test_webapi_industry(stock_info["orgId"])
    time.sleep(0.5)

    # 6. Category sweep
    test_category_sweep(stock_info)

    sep("Summary")
    ok("All tests completed.")
    info(f"Stock: {stock_info.get('zwjc')} ({code})  orgId={stock_info['orgId']}")
    info("Next step: build src/tools/finance/cninfo-announcements.ts")
    print()

if __name__ == "__main__":
    main()
