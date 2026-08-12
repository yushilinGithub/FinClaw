"""
中国政府网 - 政策频道 内容抓取
URL: https://www.gov.cn/zhengce/
"""

import time
import warnings
import requests
from requests.packages.urllib3.exceptions import InsecureRequestWarning
from bs4 import BeautifulSoup
import json
from datetime import datetime

warnings.filterwarnings("ignore", category=InsecureRequestWarning)


HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
}
BASE_URL = "https://www.gov.cn"
INDEX_URL = "https://www.gov.cn/zhengce/"


def make_session() -> requests.Session:
    """Session with SSL verification disabled — gov.cn drops connections with strict TLS."""
    s = requests.Session()
    s.verify = False
    return s


SESSION = make_session()


def normalize_url(url: str) -> str:
    """修复 gov.cn. 多余点，并确保协议为 https"""
    url = url.replace("gov.cn./", "gov.cn/")
    if url.startswith("http://"):
        url = "https://" + url[7:]
    return url


def crawl_index() -> dict:
    """抓取政策首页：最新政策列表 + 政策解读列表"""
    resp = SESSION.get(INDEX_URL, headers=HEADERS, timeout=10)
    resp.encoding = "utf-8"
    soup = BeautifulSoup(resp.text, "html.parser")

    # ---- 最新政策 ----
    latest_policies = []
    for li in soup.select("ul li"):
        a = li.select_one("a[href*='content_']")
        if not a:
            continue
        href = a.get("href", "")
        raw_url = href if href.startswith("http") else BASE_URL + href
        full_url = normalize_url(raw_url)  # fix malformed URLs at index time
        texts = [t.strip() for t in li.stripped_strings]
        date = next((t for t in texts if len(t) == 10 and t[4] == "-"), "")
        title = a.get_text(strip=True)
        if title:
            latest_policies.append({"title": title, "url": full_url, "date": date})

    # 去重
    seen = set()
    unique_policies = []
    for p in latest_policies:
        if p["url"] not in seen:
            seen.add(p["url"])
            unique_policies.append(p)

    # ---- 政策解读 ----
    interpretations = []
    seen_titles = set()
    for h5 in soup.select("h5"):
        a = h5.select_one("a")
        if not a:
            continue
        title = a.get_text(strip=True)
        href = a.get("href", "")
        if href.startswith("http"):
            full_url = normalize_url(href)
        elif href.startswith("/"):
            full_url = BASE_URL + href          # absolute path — don't prepend /zhengce/
        else:
            full_url = BASE_URL + "/zhengce/" + href   # relative path
        if title and title not in seen_titles:
            seen_titles.add(title)
            interpretations.append({"title": title, "url": full_url})

    return {
        "crawled_at": datetime.now().isoformat(),
        "latest_policies": unique_policies,
        "interpretations": interpretations,
    }


def crawl_detail(url: str) -> dict:
    """抓取单篇政策文件的标题与正文，带重试"""
    url = normalize_url(url)

    for attempt in range(3):
        try:
            resp = SESSION.get(url, headers=HEADERS, timeout=15)
            resp.encoding = "utf-8"
            break
        except requests.RequestException as e:
            if attempt == 2:
                return {"url": url, "title": "", "content": "", "error": str(e)}
            time.sleep(2 ** attempt)

    soup = BeautifulSoup(resp.text, "html.parser")

    title_tag = soup.select_one("h1, .article-title, .tit")

    # 尝试多个正文选择器（不同页面模板使用不同 id/class）
    content_tag = (
        soup.select_one("#UCAP-CONTENT")
        or soup.select_one(".article-content")
        or soup.select_one(".content")
        or soup.select_one("#content")
        or soup.select_one("article")
    )

    content = ""
    if content_tag:
        lines = [line.strip() for line in content_tag.get_text("\n").splitlines()]
        content = "\n".join(line for line in lines if line)

    return {
        "url": url,
        "title": title_tag.get_text(strip=True) if title_tag else "",
        "content": content,
    }


def main():
    print("正在抓取政策首页...")
    data = crawl_index()

    policies = [p for p in data["latest_policies"] if p["date"]]
    print(f"共找到 {len(policies)} 篇政策文件，开始逐篇抓取正文...\n")

    results = []
    empty_count = 0
    for i, p in enumerate(policies, 1):
        print(f"[{i}/{len(policies)}] {p['title']}")
        detail = crawl_detail(p["url"])
        # use the normalized URL from detail (not raw index URL)
        entry = {
            "title":   p["title"],
            "date":    p["date"],
            "url":     detail["url"],
            "content": detail["content"],
        }
        if not detail["content"]:
            empty_count += 1
            print(f"  ⚠️  正文为空 ({detail.get('error', '内容选择器未命中')})")
        results.append(entry)
        time.sleep(1)

    if results:
        first = next((r for r in results if r["content"]), results[0])
        print(f"\n{'='*50}")
        print(f"标题：{first['title']}")
        print(f"日期：{first['date']}")
        print(f"正文预览（前800字）：\n{first['content'][:800]}")

    output = {
        "crawled_at": data["crawled_at"],
        "total":      len(results),
        "empty":      empty_count,
        "policies":   results,
        "interpretations": data["interpretations"],
    }
    output_path = "gov_policy_data.json"
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(output, f, ensure_ascii=False, indent=2)
    print(f"\n✅ 全部数据已保存至 {output_path}（共 {len(results)} 篇，{empty_count} 篇正文为空）")


if __name__ == "__main__":
    main()
