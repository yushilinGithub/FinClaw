import urllib.request, urllib.parse, json, subprocess, tempfile, os

QUERY_URL = 'http://www.cninfo.com.cn/new/hisAnnouncement/query'
PDF_BASE  = 'http://static.cninfo.com.cn/'
HEADERS   = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Referer':    'http://www.cninfo.com.cn/new/disclosure/stock',
    'Content-Type': 'application/x-www-form-urlencoded',
}

def get_pdf_url(code):
    body = urllib.parse.urlencode({
        'pageNum': 1, 'pageSize': 100,
        'column': '', 'tabName': 'fulltext',
        'plate': '', 'stock': '',
        'searchkey': '业绩预增', 'secid': '',
        'category': '', 'trade': '',
        'seDate': '2026-04-13~2026-04-14',
    })
    req = urllib.request.Request(QUERY_URL, data=body.encode(), headers=HEADERS, method='POST')
    with urllib.request.urlopen(req) as r:
        raw_data = r.read().decode('utf-8')
        print(f"DEBUG: raw response={raw_data[:200]}")
        data = json.loads(raw_data)
        for item in data.get('announcements') or []:
            if item.get('secCode') == code:
                return f"{PDF_BASE}{item['adjunctUrl']}"
    return None

def read_pdf_text(pdf_url):
    req = urllib.request.Request(pdf_url, headers={'User-Agent': HEADERS['User-Agent']})
    with urllib.request.urlopen(req) as r:
        pdf_bytes = r.read()
    with tempfile.NamedTemporaryFile(suffix='.pdf', delete=False) as f:
        f.write(pdf_bytes)
        tmp = f.name
    result = subprocess.run(['pdftotext', '-enc', 'UTF-8', tmp, '-'], capture_output=True)
    os.unlink(tmp)
    return result.stdout.decode('utf-8', errors='replace')

url = get_pdf_url('600111')
if url:
    print(f"Downloading from: {url}\n")
    text = read_pdf_text(url)
    print("--- FIRST 2000 CHARACTERS OF PARSED TEXT ---")
    print(text[:2000])
else:
    print("Could not find PDF URL for 600111")
