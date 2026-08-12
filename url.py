import urllib.request, urllib.parse, json, time, datetime, sys

QUERY_URL = 'http://www.cninfo.com.cn/new/hisAnnouncement/query'
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer':    'http://www.cninfo.com.cn/new/disclosure/stock',
    'Content-Type': 'application/x-www-form-urlencoded',
}

CST = datetime.timezone(datetime.timedelta(hours=8))
now_cst = datetime.datetime.now(tz=CST)
today   = now_cst.strftime('%Y-%m-%d')

# Correct CST market-close timestamp
market_close = datetime.datetime(now_cst.year, now_cst.month, now_cst.day, 15, 0, 0, tzinfo=CST)
market_close_ms = int(market_close.timestamp() * 1000)

print(f'Now (CST)     : {now_cst.strftime("%Y-%m-%d %H:%M")}')
print(f'Market close  : {market_close.strftime("%H:%M")} CST  (ms={market_close_ms})')
print(f'Post-close    : filings with announcementTime > {market_close_ms}\n')

def fetch_all(keyword, date, page_size=100):
    all_items, total = [], 0
    for page in range(1, 5):
        body = urllib.parse.urlencode({
            'pageNum': page, 'pageSize': page_size, 'column': '',
            'tabName': 'fulltext', 'plate': '', 'stock': '',
            'searchkey': keyword, 'secid': '', 'category': '', 'trade': '',
            'seDate': f'{date}~{date}', 'sortName': '', 'sortType': '',
            'isHLtitle': 'true',
        })
        req = urllib.request.Request(QUERY_URL, data=body.encode(), headers=HEADERS, method='POST')
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                data = json.loads(r.read().decode('utf-8', errors='replace'))
            if page == 1: total = data.get('totalAnnouncement', 0)
            items = data.get('announcements') or []
            all_items.extend(items)
            if len(items) < page_size: break
        except Exception as e:
            print(f'  [ERR] {keyword} p{page}: {e}', file=sys.stderr); break
        time.sleep(0.12)
    return total, all_items

def clean(t): return t.replace('<em>','').replace('</em>','').strip()
def is_st(name): return name.startswith('ST') or name.startswith('*ST') or name.startswith('退')

NEG = ['预降','续亏','首亏','亏损','减少','取消','注销','减持计划','被动增持',
        '行权结果','实施进展','退市','风险警示','终止','核查意见','法律意见书']
FALSE_BUY = ['被动增持','被动增加','回购注销','触及整数倍','增资参股','持续督导','增资']

SCANS = [
    # (keyword, false-pos filter, base_score, label)
    ('业绩预增',  None,       5, '业绩预增  — profit upgrade'),
    ('扭亏为盈',  None,       5, '扭亏为盈  — loss-to-profit'),
    ('业绩快报',  None,       4, '业绩快报  — preliminary flash results'),
    ('重大合同',  None,       4, '重大合同  — major contract win'),
    ('股权激励',  ['取消','注销','行权结果','授予结果','实施进展','考核结果'], 3, '股权激励  — equity incentive plan'),
    ('增持',      FALSE_BUY,  3, '增持     — insider buy'),
    ('回购',      None,       3, '回购     — share buyback'),
    ('重大资产',  None,       4, '重大资产  — major asset event'),
    ('业绩预告',  None,       2, '业绩预告  — earnings preview'),
    ('战略合作',  None,       2, '战略合作  — strategic partnership'),
]

candidates = {}  # code → {name, signals, score, filings}

print('═'*68)
print(f'POST-CLOSE CNINFO SWEEP — {today}  (market closed {market_close.strftime("%H:%M")} CST)')
print('═'*68)

for keyword, skip_pats, base_score, label in SCANS:
    total, items = fetch_all(keyword, today)

    post = []
    for item in items:
        ms    = item.get('announcementTime', 0)
        if ms <= market_close_ms: continue          # pre-close or midnight placeholder → skip
        code  = item.get('secCode', '')
        name  = item.get('secName', '')
        title = clean(item.get('announcementTitle',''))
        if len(code) != 6: continue
        if is_st(name): continue
        if keyword not in title: continue
        if any(p in title for p in NEG): continue
        if skip_pats and any(p in title for p in skip_pats): continue
        dt = datetime.datetime.fromtimestamp(ms/1000, tz=CST)
        post.append((code, name, title, dt))

    sym = '★' if post else '○'
    print(f'\n{sym} [{label}]  total today={total}  post-close hits={len(post)}')
    for code, name, title, dt in sorted(post, key=lambda x: x[3], reverse=True):
        t = title[:58]+'…' if len(title)>58 else title
        print(f'    {dt.strftime("%H:%M")} CST  {code}  {name:<10}  {t}')
        if code not in candidates:
            candidates[code] = {'name': name, 'signals': [], 'score': 0, 'times': []}
        candidates[code]['signals'].append(keyword)
        candidates[code]['score'] += base_score
        candidates[code]['times'].append(dt.strftime('%H:%M'))

    time.sleep(0.15)

# ── Final ranked list ──────────────────────────────────────────────────────────
print('\n\n' + '═'*68)
print('TOMORROW LIMIT-UP CANDIDATES (ranked by signal strength)')
print('═'*68)

if not candidates:
    print('\nNo post-close filings found. Market may still be processing disclosures.')
    print('Re-run after 20:00 CST when most companies have filed.')
else:
    ranked = sorted(candidates.items(), key=lambda x: -x[1]['score'])
    print(f'\n{"#":<3} {"Code":<8} {"Name":<12} {"Signals":<35} {"Score":>5}  {"Filed"}')
    print('-'*80)
    for i,(code,v) in enumerate(ranked, 1):
        sigs  = ' + '.join(v['signals'])
        times = ', '.join(sorted(set(v['times'])))
        tier  = '★★★' if v['score'] >= 8 else ('★★' if v['score'] >= 5 else '★')
        print(f'{i:<3} {code:<8} {v["name"]:<12} {sigs:<35} {v["score"]:>5}  {times}  {tier}')

    print(f'\nTotal candidates: {len(candidates)}')
    print('Score guide: ≥8=very high, 5-7=high, 2-4=moderate')
    print('Verify with get_sina_stock_info before market open tomorrow.')