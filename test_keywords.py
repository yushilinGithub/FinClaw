"""
test_keywords.py — probe CNINFO keyword coverage and PDF content quality.

For each candidate keyword:
  1. Fetch market_scan results (3-day window)
  2. Download + extract text from the first 2 PDFs
  3. Print hit count, sample titles, and extracted content snippet

Usage:
    python3 test_keywords.py
"""

import urllib.request, urllib.parse, json, time, datetime, subprocess, sys, re, os, tempfile

# ── Config ─────────────────────────────────────────────────────────────────────

QUERY_URL = 'http://www.cninfo.com.cn/new/hisAnnouncement/query'
PDF_BASE  = 'http://static.cninfo.com.cn/'
HEADERS   = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer':    'http://www.cninfo.com.cn/new/disclosure/stock',
    'Content-Type': 'application/x-www-form-urlencoded',
}

CST = datetime.timezone(datetime.timedelta(hours=8))
today     = datetime.datetime.now(tz=CST)
yesterday = (today - datetime.timedelta(days=1)).strftime('%Y-%m-%d')
tomorrow  = (today + datetime.timedelta(days=1)).strftime('%Y-%m-%d')
DATE_RANGE = f'{yesterday}~{tomorrow}'

# ── Keywords to probe ──────────────────────────────────────────────────────────
# (keyword, negative_filter, description)
# Group A: already in cninfo-discovery-scanner
# Group B: in test_limitup.py but not scanner
# Group C: new candidates

KEYWORDS = [
    # ── Group A: existing scanner (baseline) ──────────────────────────────────
    ('业绩预增',  ['预降','续亏','首亏','亏损'],       'A - profit upgrade'),
    ('扭亏为盈',  [],                                  'A - turnaround'),
    ('业绩快报',  ['亏损','下降','减少'],               'A - flash results'),
    ('增持',      ['被动增持','减持计划','增资','进展'], 'A - insider buy'),
    ('股权激励',  ['取消','注销','行权结果','进展'],     'A - equity incentive'),

    # ── Group B: from test_limitup.py ─────────────────────────────────────────
    ('重大合同',  ['终止','取消','进展'],               'B - major contract'),
    ('中标',      ['终止','取消','流标'],               'B - bid win'),
    ('并购重组',  ['终止','取消','失败'],               'B - M&A'),
    ('定增',      ['终止','取消','失败'],               'B - private placement'),
    ('回购',      ['终止','取消','完成','进展'],         'B - buyback'),
    ('获得订单',  ['终止','取消'],                      'B - order received'),

    # ── Group C: new candidates ───────────────────────────────────────────────
    ('扩产',      ['终止','取消','暂缓'],               'C - capacity expansion'),
    ('产品获批',  ['终止','取消','撤回'],               'C - product approval'),
    ('专利授权',  ['终止','无效','撤销'],               'C - patent licensing'),
    ('境外合同',  ['终止','取消'],                      'C - overseas contract'),
    ('战略投资',  ['终止','取消'],                      'C - strategic investment'),
]

# ── Fetch ──────────────────────────────────────────────────────────────────────

def fetch_keyword(keyword, date_range, max_pages=2):
    all_items, total = [], 0
    for page in range(1, max_pages + 1):
        body = urllib.parse.urlencode({
            'pageNum': page, 'pageSize': 30,
            'column': '', 'tabName': 'fulltext',
            'plate': '', 'stock': '',
            'searchkey': keyword, 'secid': '',
            'category': '', 'trade': '',
            'seDate': date_range,
            'sortName': '', 'sortType': '',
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
            if len(items) < 30:
                break
        except Exception as e:
            print(f'  [ERR] {e}', file=sys.stderr)
            break
        time.sleep(0.15)
    return total, all_items

# ── PDF extraction ─────────────────────────────────────────────────────────────

def read_pdf(adj_url):
    if not adj_url:
        return ''
    url = PDF_BASE + adj_url
    try:
        req = urllib.request.Request(url, headers={
            'User-Agent': HEADERS['User-Agent'],
            'Referer': 'http://www.cninfo.com.cn/',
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
        text = result.stdout.decode('utf-8', errors='replace').strip()
        return text
    except Exception as e:
        return f'[PDF_ERR: {e}]'

def clean(t):
    return t.replace('<em>', '').replace('</em>', '').strip()

def is_st(name):
    return name.startswith('ST') or name.startswith('*ST') or name.startswith('退')

def snippet(text, maxlen=400):
    """Extract the most informative part of PDF text."""
    if not text or len(text) < 20:
        return '[empty]'
    # Try to find the main content body (skip boilerplate headers)
    # Look for key financial/business content markers
    markers = ['主要原因', '业绩变动', '合同金额', '中标金额', '增持计划',
               '激励计划', '扩产', '获批', '专利', '投资金额', '预计净利润']
    for m in markers:
        idx = text.find(m)
        if idx != -1:
            start = max(0, idx - 50)
            return text[start:start + maxlen].replace('\n', ' ').strip()
    # Fallback: skip first 200 chars (usually header) and take next chunk
    return text[200:200 + maxlen].replace('\n', ' ').strip()

# ── Main ───────────────────────────────────────────────────────────────────────

print('=' * 72)
print(f'CNINFO KEYWORD PROBE — window: {yesterday} ~ {tomorrow}')
print('=' * 72)

results = {}

for keyword, neg_pats, desc in KEYWORDS:
    total, items = fetch_keyword(keyword, DATE_RANGE)

    # Filter
    hits = []
    for item in items:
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
        if any(p in title for p in neg_pats):
            continue
        hits.append((code, name, title, adj))

    results[keyword] = {'total': total, 'hits': hits, 'desc': desc}

    status = '★' if hits else '○'
    print(f'\n{status} [{desc}]')
    print(f'  API total={total}  after filter={len(hits)}')
    for code, name, title, _ in hits[:3]:
        t = title[:60] + '…' if len(title) > 60 else title
        print(f'  {code} {name:<10} {t}')

    time.sleep(0.15)

# ── PDF reading pass ───────────────────────────────────────────────────────────

print(f'\n\n{"=" * 72}')
print('PDF CONTENT EXTRACTION — top 2 hits per keyword')
print('=' * 72)

for keyword, _, desc in KEYWORDS:
    r = results[keyword]
    hits = r['hits']
    if not hits:
        continue

    print(f'\n── [{desc}] ({len(hits)} hits) ──')
    sample = hits[:2]
    for code, name, title, adj in sample:
        print(f'  {code} {name} | {title[:55]}')
        text = read_pdf(adj)
        if not text:
            print(f'    PDF: [no adjunct or empty]')
        elif text.startswith('[PDF_ERR'):
            print(f'    PDF: {text}')
        else:
            print(f'    PDF chars: {len(text)}')
            print(f'    Snippet: {snippet(text)}')
        time.sleep(0.1)

# ── Summary table ──────────────────────────────────────────────────────────────

print(f'\n\n{"=" * 72}')
print('SUMMARY — keyword usefulness assessment')
print('=' * 72)
print(f'{"Keyword":<12} {"Group":<4} {"API":>6} {"Filtered":>8}  Description')
print('─' * 72)
for keyword, _, desc in KEYWORDS:
    r = results[keyword]
    group = desc.split(' - ')[0]
    print(f'{keyword:<12} {group:<4} {r["total"]:>6} {len(r["hits"]):>8}  {desc}')
