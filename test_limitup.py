"""
test_limitup.py — CNINFO post-close sweep for tomorrow's limit-up candidates.

Strategy: cast the widest possible net over CNINFO filings, then verify each
hit by reading the PDF and scoring the actual content quality.

Usage:
    python3 test_limitup.py               # predict next trading day
    python3 test_limitup.py --date 2026-04-11   # backtest specific date
    python3 test_limitup.py --no-pdf            # skip PDF reading (fast mode)
"""

import urllib.request, urllib.parse, json, time, datetime, subprocess, sys, re, os, tempfile
from collections import defaultdict

# ── Config ─────────────────────────────────────────────────────────────────────

QUERY_URL = 'http://www.cninfo.com.cn/new/hisAnnouncement/query'
PDF_BASE  = 'http://static.cninfo.com.cn/'
HEADERS   = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer':    'http://www.cninfo.com.cn/new/disclosure/stock',
    'Content-Type': 'application/x-www-form-urlencoded',
}

CST = datetime.timezone(datetime.timedelta(hours=8))

# Parse CLI args
READ_PDF = '--no-pdf' not in sys.argv
BACKTEST_DATE = None
for i, a in enumerate(sys.argv):
    if a == '--date' and i + 1 < len(sys.argv):
        BACKTEST_DATE = sys.argv[i + 1]

# ── Compute time window ─────────────────────────────────────────────────────────

now_cst = datetime.datetime.now(tz=CST)

if BACKTEST_DATE:
    # Backtest: scan filings for the given date (as if we ran after close that day)
    d = datetime.datetime.strptime(BACKTEST_DATE, '%Y-%m-%d').replace(tzinfo=CST)
    market_close = d.replace(hour=15, minute=0, second=0)
    DATE_START   = BACKTEST_DATE
    # date_end = next trading day (approx)
    next_day = (d + datetime.timedelta(days=3)).strftime('%Y-%m-%d')  # +3 covers weekend
    DATE_END = next_day
    label = f'BACKTEST {BACKTEST_DATE}'
else:
    # Live: everything filed after last Friday's close (or today's close if weekday)
    # Find last trading day close
    weekday = now_cst.weekday()  # 0=Mon, 5=Sat, 6=Sun
    if weekday == 6:   # Sunday → last close was Friday
        days_back = 2
    elif weekday == 5: # Saturday → last close was Friday
        days_back = 1
    else:              # Weekday → today's close
        days_back = 0
    last_trading = now_cst - datetime.timedelta(days=days_back)
    market_close = last_trading.replace(hour=15, minute=0, second=0, microsecond=0)
    DATE_START   = "2026-04-15" #market_close.strftime('%Y-%m-%d')
    DATE_END     =  "2026-04-16" #(now_cst + datetime.timedelta(days=1)).strftime('%Y-%m-%d')
    label = f'LIVE SWEEP → {(now_cst + datetime.timedelta(days=days_back)).strftime("%Y-%m-%d")} (next trading day)'

market_close_ms = int(market_close.timestamp() * 1000)

# ── Keyword definitions ─────────────────────────────────────────────────────────
# (keyword, negative_filter_patterns, base_score, description)

SCANS = [
    # ── Tier 1: Earnings catalysts ──────────────────────────────────────────────
    ('业绩预增',
     ['预降','续亏','首亏','亏损','取消','终止'],
     6, '业绩预增 — profit upgrade (YoY >50%)'),

    ('扭亏为盈',
     ['取消','终止'],
     6, '扭亏为盈 — loss-to-profit turnaround'),

    ('业绩快报',
     ['亏损','下降','减少','终止'],
     5, '业绩快报 — preliminary flash results'),

    ('业绩预告',
     ['预降','续亏','首亏','亏损','减少','不确定','难以判断','终止'],
     3, '业绩预告 — earnings preview (positive direction only)'),

    # ── Tier 1: Event catalysts ─────────────────────────────────────────────────
    ('重大合同',
     ['终止','取消','进展'],   # exclude "progress reports" — only new wins
     5, '重大合同 — major contract win'),

    ('中标',
     ['终止','取消','放弃','流标'],
     5, '中标 — bid / tender win'),

    ('重大资产',
     ['终止','取消','失败','风险'],
     5, '重大资产 — major asset acquisition / restructuring'),

    ('并购重组',
     ['终止','取消','失败'],
     5, '并购重组 — M&A restructuring'),

    ('定增',
     ['终止','取消','失败'],
     4, '定增 — private placement (capital raise)'),

    # ── Tier 2: Management conviction ───────────────────────────────────────────
    ('股权激励',
     ['取消','注销','行权结果','授予结果','实施进展','考核结果','归属结果','上市公告'],
     4, '股权激励 — equity incentive plan (new grant only)'),

    ('增持',
     ['被动增持','被动增加','回购注销','触及整数倍','增资参股','持续督导',
      '增资','法律意见书','核查意见','计划过半','进展公告','实施完毕'],
     4, '增持 — insider buy (new commitment only)'),

    ('回购',
     ['终止','取消','注销','变更','完成','结果','进展'],  # exclude admin/completion filings
     3, '回购 — new buyback announcement'),

    # ── Tier 3: Softer catalysts ────────────────────────────────────────────────
    ('战略合作',
     ['终止','取消'],
     2, '战略合作 — strategic partnership'),

    ('战略投资',
     ['终止','取消'],
     3, '战略投资 — received strategic investment'),

    ('获得订单',
     ['终止','取消'],
     4, '获得订单 — major order received'),

    ('政府补贴',
     ['追回','退回','终止'],
     2, '政府补贴 — government subsidy'),
]

# Global negative patterns — applied to ALL keywords
NEG_GLOBAL = [
    '退市', '风险警示', '立案调查', '财务造假', '债务违约',
    '被动增持', '减持计划',
]

def clean(t):
    return t.replace('<em>', '').replace('</em>', '').strip()

def is_st(name):
    return name.startswith('ST') or name.startswith('*ST') or name.startswith('退')

# ── CNINFO fetch ────────────────────────────────────────────────────────────────

def fetch_keyword(keyword, skip_pats, date_start, date_end, max_pages=4):
    all_items, total = [], 0
    for page in range(1, max_pages + 1):
        body = urllib.parse.urlencode({
            'pageNum':   page,   'pageSize': 100,
            'column':    '',     'tabName':  'fulltext',
            'plate':     '',     'stock':    '',
            'searchkey': keyword,'secid':    '',
            'category':  '',     'trade':    '',
            'seDate':    f'{date_start}~{date_end}',
            'sortName':  '',     'sortType': '',
            'isHLtitle': 'true',
        })
        req = urllib.request.Request(
            QUERY_URL, data=body.encode(), headers=HEADERS, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                data = json.loads(r.read().decode('utf-8', errors='replace'))
            if page == 1:
                total = data.get('totalAnnouncement', 0)
            items = data.get('announcements') or []
            all_items.extend(items)
            if len(items) < 100:
                break
        except Exception as e:
            print(f'  [WARN] {keyword} p{page}: {e}', file=sys.stderr)
            break
        time.sleep(0.12)
    return total, all_items

# ── PDF reading ─────────────────────────────────────────────────────────────────

def read_pdf_text(pdf_url):
    """Download PDF and extract text using pdftotext."""
    if not pdf_url:
        return ''
    try:
        req = urllib.request.Request(pdf_url, headers={
            'User-Agent': HEADERS['User-Agent'],
            'Referer':    'http://www.cninfo.com.cn/',
        })
        with urllib.request.urlopen(req, timeout=20) as r:
            pdf_bytes = r.read()
        with tempfile.NamedTemporaryFile(suffix='.pdf', delete=False) as f:
            f.write(pdf_bytes)
            tmp = f.name
        result = subprocess.run(
            ['pdftotext', '-enc', 'UTF-8', tmp, '-'],
            capture_output=True, timeout=10
        )
        os.unlink(tmp)
        return result.stdout.decode('utf-8', errors='replace')
    except Exception as e:
        return ''

# ── PDF content scoring ─────────────────────────────────────────────────────────

def score_pdf_content(text, keyword):
    """
    Read PDF text and return (content_bonus, content_flag, summary).
    content_bonus: +ve = genuine positive, -ve = red flag
    content_flag:  'GENUINE' | 'WEAK' | 'NONRECURRING' | 'UNREADABLE'
    summary:       key figure extracted
    """
    if not text or len(text) < 50:
        return 0, 'UNREADABLE', 'PDF unreadable'

    bonus = 0
    flags = []
    summary_parts = []

    # ── Earnings filings: extract profit growth % ───────────────────────────────
    if keyword in ('业绩预增', '扭亏为盈', '业绩快报', '业绩预告'):
        # Extract YoY growth percentages
        pct_matches = re.findall(r'同比(?:增加|增长|上升|提升)[^\d]*(\d+\.?\d*)\s*%', text)
        if pct_matches:
            pcts = [float(p) for p in pct_matches]
            max_pct = max(pcts)
            summary_parts.append(f'YoY +{max_pct:.1f}%')
            if max_pct >= 100:
                bonus += 3
            elif max_pct >= 50:
                bonus += 2
            elif max_pct >= 20:
                bonus += 1

        # Extract absolute profit figures (万元)
        profit_matches = re.findall(r'净利润[^。\n]*?(\d[\d,]*)\s*万元', text)
        if profit_matches:
            amounts = [int(p.replace(',', '')) for p in profit_matches]
            max_amt = max(amounts)
            if max_amt >= 100000:   # ≥10亿
                bonus += 2
                summary_parts.append(f'净利润≥{max_amt//10000}亿')
            elif max_amt >= 10000:  # ≥1亿
                bonus += 1
                summary_parts.append(f'净利润≥{max_amt//10000}亿')

        # Red flag: growth driven by non-recurring items
        nonrecurring_phrasing = [
            '非经常性损益', '公允价值变动', '处置资产', '政府补助', '投资收益',
            '资产处置', '股权转让', '债务重组',
        ]
        nr_hits = [p for p in nonrecurring_phrasing if p in text]
        if nr_hits:
            # Check if non-recurring is the PRIMARY driver
            if '主要原因' in text or '主要来源' in text or '主要系' in text:
                main_body = text[text.find('主要原因') if '主要原因' in text else text.find('主要系'):][:500]
                if any(p in main_body for p in nr_hits):
                    bonus -= 2
                    flags.append('NONRECURRING')
                    summary_parts.append(f'⚠️ non-recurring: {nr_hits[0]}')

        # Look for扭亏for loss-to-profit keywords
        if '扭亏' in text or '由亏转盈' in text:
            bonus += 2
            flags.append('TURNAROUND')
            summary_parts.append('扭亏为盈 confirmed')

    # ── Major contract: extract contract value ──────────────────────────────────
    elif keyword in ('重大合同', '中标', '获得订单'):
        amt_matches = re.findall(r'(\d[\d,\.]*)\s*(?:亿元|亿人民币|亿)', text)
        wan_matches = re.findall(r'(\d[\d,\.]*)\s*万元', text)
        if amt_matches:
            amounts = [float(a.replace(',', '')) for a in amt_matches]
            max_yi = max(amounts)
            summary_parts.append(f'合同金额≈{max_yi:.1f}亿')
            if max_yi >= 10:
                bonus += 3
            elif max_yi >= 1:
                bonus += 2
            elif max_yi >= 0.5:
                bonus += 1
        elif wan_matches:
            amounts = [float(a.replace(',', '')) for a in wan_matches[:5]]
            max_wan = max(amounts)
            summary_parts.append(f'合同金额≈{max_wan:.0f}万')
            if max_wan >= 5000:
                bonus += 1

    # ── Equity incentive: check if it's a new first grant ──────────────────────
    elif keyword == '股权激励':
        if any(p in text for p in ['首次授予', '第一次授予', '初次授予']):
            bonus += 3
            flags.append('FIRST_GRANT')
            summary_parts.append('首次授予 confirmed')
        elif '预留授予' in text:
            bonus += 1
            summary_parts.append('预留授予')

    # ── Insider buy: extract amount and price ───────────────────────────────────
    elif keyword == '增持':
        amt_matches = re.findall(r'增持[^。\n]*?(\d[\d,\.]*)\s*万(?:元|股)', text)
        if amt_matches:
            summary_parts.append(f'增持≈{amt_matches[0]}万')
        if '承诺' in text and '增持' in text:
            bonus += 1
            flags.append('COMMITTED')

    # ── M&A: check if it's a new announcement vs progress report ───────────────
    elif keyword in ('重大资产', '并购重组', '定增'):
        if any(p in text for p in ['首次披露', '筹划', '拟', '计划收购', '拟收购']):
            bonus += 2
            flags.append('NEW_ANNOUNCEMENT')
            summary_parts.append('new M&A announced')
        elif '进展' in text or '实施情况' in text:
            bonus -= 1
            flags.append('PROGRESS_ONLY')
            summary_parts.append('progress report only')

    flag = flags[0] if flags else 'GENUINE'
    summary = ' | '.join(summary_parts) if summary_parts else 'no details extracted'
    return bonus, flag, summary

# ── Main sweep ──────────────────────────────────────────────────────────────────

print('═' * 72)
print(f'CNINFO LIMIT-UP SWEEP — {label}')
print(f'Window: after {market_close.strftime("%Y-%m-%d %H:%M")} CST → {DATE_END}')
print(f'PDF reading: {"ON" if READ_PDF else "OFF (fast mode)"}')
print('═' * 72)

# code → {name, signals, base_score, pdf_bonus, times, pdf_summaries, adjuncts}
candidates = defaultdict(lambda: {
    'name': '', 'signals': [], 'base_score': 0,
    'pdf_bonus': 0, 'pdf_flag': '',
    'times': [], 'pdf_summaries': [], 'adjuncts': [],
})

for keyword, skip_pats, base_score, label_desc in SCANS:
    total, all_items = fetch_keyword(keyword, skip_pats, DATE_START, DATE_END)

    post = []
    for item in all_items:
        ms    = item.get('announcementTime', 0)
        if ms <= market_close_ms:
            continue
        code  = item.get('secCode', '')
        name  = item.get('secName', '')
        title = clean(item.get('announcementTitle', ''))
        adj   = item.get('adjunctUrl', '')

        if len(code) != 6:
            continue
        if is_st(name):
            continue
        if keyword not in title:
            continue
        if any(p in title for p in NEG_GLOBAL):
            continue
        if skip_pats and any(p in title for p in skip_pats):
            continue

        dt = datetime.datetime.fromtimestamp(ms / 1000, tz=CST)
        post.append((code, name, title, dt, adj))

        c = candidates[code]
        c['name'] = name
        c['times'].append(dt.strftime('%m-%d %H:%M'))
        if adj:
            c['adjuncts'].append(adj)

        if keyword not in c['signals']:
            c['signals'].append(keyword)
            c['base_score'] += base_score

    sym = '★' if post else '○'
    print(f'\n{sym} [{label_desc}]  total={total}  post-close hits={len(post)}')
    for code, name, title, dt, adj in sorted(post, key=lambda x: x[3], reverse=True)[:4]:
        t = title[:58] + '…' if len(title) > 58 else title
        print(f'   {dt.strftime("%m-%d %H:%M")} CST  {code}  {name:<10}  {t}')

    time.sleep(0.15)

# ── Apply dual-signal bonus ────────────────────────────────────────────────────

for code, c in candidates.items():
    sigs = c['signals']
    if len(sigs) >= 2:
        c['base_score'] += 2
    # Insider buy + earnings = very rare, very strong
    if '增持' in sigs and any(s in sigs for s in ['业绩预增', '扭亏为盈', '业绩快报', '业绩预告']):
        c['base_score'] += 3
    # M&A + equity incentive = management aligned with restructuring
    if any(s in sigs for s in ['重大资产', '并购重组']) and '股权激励' in sigs:
        c['base_score'] += 2

# ── PDF reading pass ────────────────────────────────────────────────────────────

if READ_PDF and candidates:
    print(f'\n\n{"─"*72}')
    print(f'PDF VERIFICATION PASS — reading {len(candidates)} candidates')
    print('─' * 72)

    for code, c in list(candidates.items()):
        adj = c['adjuncts'][0] if c['adjuncts'] else ''
        if not adj:
            continue
        pdf_url = f'{PDF_BASE}{adj}'
        text = read_pdf_text(pdf_url)
        # Use the first signal keyword for content scoring
        kw = c['signals'][0] if c['signals'] else ''
        bonus, flag, summary = score_pdf_content(text, kw)
        c['pdf_bonus'] = bonus
        c['pdf_flag']  = flag
        c['pdf_summaries'].append(summary)
        flag_icon = '✅' if flag == 'GENUINE' else ('⚠️' if flag in ('NONRECURRING', 'WEAK') else '📄')
        print(f'  {code} {c["name"]:<10} [{flag_icon} {flag}] {summary}')
        time.sleep(0.1)

# ── Final ranking ───────────────────────────────────────────────────────────────

print(f'\n\n{"═"*72}')
print('RANKED LIMIT-UP CANDIDATES FOR TOMORROW')
print('═' * 72)

ranked = sorted(
    candidates.items(),
    key=lambda x: -(x[1]['base_score'] + x[1]['pdf_bonus'])
)

print(f'{"#":<3} {"Code":<8} {"Name":<12} {"Base":>4} {"PDF":>4} {"Tot":>4}  {"★":>3}  Signals')
print(f'{"":3} {"":8} {"":12} {"":4} {"":4} {"":4}  {"":3}  PDF summary')
print('─' * 72)

for i, (code, c) in enumerate(ranked, 1):
    total_score = c['base_score'] + c['pdf_bonus']
    tier = '★★★' if total_score >= 10 else ('★★' if total_score >= 6 else '★')
    sigs = ' + '.join(c['signals'])
    filed = sorted(set(c['times']))[0] if c['times'] else '?'
    pdf_sum = c['pdf_summaries'][0] if c['pdf_summaries'] else '—'
    flag_icon = ''
    if c['pdf_flag'] == 'NONRECURRING': flag_icon = '⚠️ '
    elif c['pdf_flag'] == 'TURNAROUND':  flag_icon = '🔄 '
    elif c['pdf_flag'] == 'FIRST_GRANT': flag_icon = '🎯 '
    elif c['pdf_flag'] == 'NEW_ANNOUNCEMENT': flag_icon = '🆕 '

    print(f'{i:<3} {code:<8} {c["name"]:<12} {c["base_score"]:>4} {c["pdf_bonus"]:>+4} {total_score:>4}  {tier:<4} {sigs}')
    print(f'    [{filed}] {flag_icon}{pdf_sum}')

print(f'\n{"─"*72}')
print(f'Total candidates: {len(candidates)}')
print(f'★★★ (score≥10): {sum(1 for _,c in ranked if c["base_score"]+c["pdf_bonus"]>=10)}')
print(f'★★  (score 6-9): {sum(1 for _,c in ranked if 6<=c["base_score"]+c["pdf_bonus"]<=9)}')
print(f'★   (score <6):  {sum(1 for _,c in ranked if c["base_score"]+c["pdf_bonus"]<6)}')
print()
print('Next step: run get_sina_stock_info on ★★★ and ★★ candidates to verify')
print('           Friday close price, book.signal, and RSI before market open.')
