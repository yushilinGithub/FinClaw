
import urllib.request, urllib.parse, json, time, datetime, sys, re
from collections import defaultdict

QUERY_URL = 'http://www.cninfo.com.cn/new/hisAnnouncement/query'
PDF_BASE  = 'http://static.cninfo.com.cn/'
HEADERS   = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer':    'http://www.cninfo.com.cn/new/disclosure/stock',
    'Content-Type': 'application/x-www-form-urlencoded',
}
CST = datetime.timezone(datetime.timedelta(hours=8))

# Hardcoded dates from the previous run to ensure consistency
DATE_START = "2026-04-13"
DATE_END   = "2026-04-14"
market_close = datetime.datetime(2026, 4, 13, 15, 0, 0, tzinfo=CST)
market_close_ms = int(market_close.timestamp() * 1000)

SCANS = [
    ('业绩预增', ['预降','续亏','首亏','亏损','取消','终止']),
    ('扭亏为盈', ['取消','终止']),
    ('业绩快报', ['亏损','下降','减少','终止']),
    ('业绩预告', ['预降','续亏','首亏','亏损','减少','不确定','难以判断','终止']),
    ('重大合同', ['终止','取消','进展']),
    ('中标', ['终止','取消','放弃','流标']),
    ('重大资产', ['终止','取消','失败','风险']),
    ('并购重组', ['终止','取消','失败']),
    ('定增', ['终止','取消','失败']),
    ('股权激励', ['取消','注销','行权结果','授予结果','实施进展','考核结果','归属结果','上市公告']),
    ('增持', ['被动增持','被动增加','回购注销','触及整数倍','增资参股','持续督导','增资','法律意见书','核查意见','计划过半','进展公告','实施完毕']),
    ('回购', ['终止','取消','注销','变更','完成','结果','进展']),
    ('战略合作', ['终止','取消']),
    ('战略投资', ['终止','取消']),
    ('获得订单', ['终止','取消']),
    ('政府补贴', ['追回','退回','终止']),
]

NEG_GLOBAL = ['退市', '风险警示', '立案调查', '财务造假', '债务违约', '被动增持', '减持计划']

def clean(t): return t.replace('<em>', '').replace('</em>', '').strip()
def is_st(name): return name.startswith('ST') or name.startswith('*ST') or name.startswith('退')

def fetch_keyword(keyword, skip_pats, date_start, date_end, max_pages=4):
    all_items = []
    for page in range(1, max_pages + 1):
        body = urllib.parse.urlencode({
            'pageNum': page, 'pageSize': 100, 'column': '', 'tabName': 'fulltext',
            'plate': '', 'stock': '', 'searchkey': keyword, 'secid': '',
            'category': '', 'trade': '', 'seDate': f'{date_start}~{date_end}',
            'sortName': '', 'sortType': '', 'isHLtitle': 'true',
        })
        req = urllib.request.Request(QUERY_URL, data=body.encode(), headers=HEADERS, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                data = json.loads(r.read().decode('utf-8', errors='replace'))
            items = data.get('announcements') or []
            all_items.extend(items)
            if len(items) < 100: break
        except: break
        time.sleep(0.1)
    return all_items

candidates = {}

for keyword, skip_pats in SCANS:
    items = fetch_keyword(keyword, skip_pats, DATE_START, DATE_END)
    for item in items:
        ms = item.get('announcementTime', 0)
        if ms <= market_close_ms: continue
        code = item.get('secCode', '')
        name = item.get('secName', '')
        title = clean(item.get('announcementTitle', ''))
        adj = item.get('adjunctUrl', '')
        if len(code) != 6 or is_st(name) or keyword not in title: continue
        if any(p in title for p in NEG_GLOBAL) or (skip_pats and any(p in title for p in skip_pats)): continue
        
        if code not in candidates:
            candidates[code] = {
                'name': name,
                'signals': [],
                'adjuncts': [],
                'titles': []
            }
        if keyword not in candidates[code]['signals']:
            candidates[code]['signals'].append(keyword)
        if adj not in candidates[code]['adjuncts']:
            candidates[code]['adjuncts'].append(adj)
            candidates[code]['titles'].append(title)

print(json.dumps(candidates, ensure_ascii=False, indent=2))
