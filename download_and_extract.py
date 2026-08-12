
import json, os, urllib.request, subprocess, time

PDF_BASE = 'http://static.cninfo.com.cn/'
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
}

def download_and_extract():
    if not os.path.exists('texts'): os.makedirs('texts')
    with open('candidates.json', 'r') as f:
        candidates = json.load(f)
    
    for code, data in candidates.items():
        for i, adj in enumerate(data['adjuncts']):
            url = PDF_BASE + adj
            text_file = f"texts/{code}_{i}.txt"
            if os.path.exists(text_file): continue
            
            print(f"Processing {code} ({data['name']}) - {i}...")
            try:
                req = urllib.request.Request(url, headers=HEADERS)
                with urllib.request.urlopen(req, timeout=20) as r:
                    pdf_bytes = r.read()
                
                tmp_pdf = f"tmp_{code}_{i}.pdf"
                with open(tmp_pdf, 'wb') as f_pdf:
                    f_pdf.write(pdf_bytes)
                
                subprocess.run(['pdftotext', '-enc', 'UTF-8', tmp_pdf, text_file], check=True)
                os.unlink(tmp_pdf)
            except Exception as e:
                print(f"Error processing {code}: {e}")
            time.sleep(0.1)

if __name__ == "__main__":
    download_and_extract()
