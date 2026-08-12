"""
巨潮资讯网 - 首页数据抓取
URL: https://www.cninfo.com.cn/new/index

覆盖模块：
1. 最新公告（API: POST /new/hisAnnouncement/query）
2. 公告 PDF 正文提取（下载 PDF -> pdfplumber 解析文字）
3. 大宗交易明细（API: POST /data20/ints/detail）
4. 互动问答（API: GET /new/companyReplies/getAnswersList）
5. 首页 HTML 公告（服务端渲染，直接解析）

依赖：pip install requests beautifulsoup4 pdfplumber
"""

import io
import time
import datetime
import json
import requests
import pdfplumber
from bs4 import BeautifulSoup


BASE        = "https://www.cninfo.com.cn"
DATA20_BASE = "http://www.cninfo.com.cn/data20"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Referer": "https://www.cninfo.com.cn/new/index",
}


# ──────────────────────────────────────────────
# 1. 最新公告列表
# ──────────────────────────────────────────────
def fetch_announcements(page_size: int = 20, page_num: int = 1,
                        plate: str = "") -> list[dict]:
    """
    获取最新公告列表。
    plate 可筛选板块，空字符串 = 全市场。
    常用值：szse(深主板) sse(沪主板) gem(创业板) star(科创板) bj(北交所)
    """
    url = BASE + "/new/hisAnnouncement/query"
    payload = {
        "stock":     "",
        "tabName":   "fulltext",
        "pageSize":  page_size,
        "pageNum":   page_num,
        "column":    plate or "",
        "category":  "",
        "plate":     plate,
        "seDate":    "",
        "searchkey": "",
        "secid":     "",
        "sortName":  "",
        "sortType":  "",
        "isHLtitle": "true",
    }
    hdrs = {**HEADERS,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest"}
    resp = requests.post(url, data=payload, headers=hdrs, timeout=10)
    resp.raise_for_status()
    data = resp.json()

    results = []
    for ann in data.get("announcements", []):
        ts = ann.get("announcementTime", 0) / 1000
        date_str = datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d") if ts else ""
        adj_url = ann.get("adjunctUrl", "")
        pdf_url = f"https://static.cninfo.com.cn/{adj_url}" if adj_url else ""
        results.append({
            "sec_code": ann.get("secCode", ""),
            "sec_name": ann.get("secName", ""),
            "title":    ann.get("announcementTitle", ""),
            "date":     date_str,
            "pdf_url":  pdf_url,
            "ann_id":   ann.get("announcementId", ""),
        })
    return results


# ──────────────────────────────────────────────
# 2. 公告 PDF 正文提取
# ──────────────────────────────────────────────
def fetch_pdf_content(pdf_url: str) -> str:
    """下载公告 PDF 并提取全文，返回清理后的纯文本。"""
    resp = requests.get(pdf_url, headers=HEADERS, timeout=20)
    resp.raise_for_status()
    text_pages = []
    with pdfplumber.open(io.BytesIO(resp.content)) as pdf:
        for page in pdf.pages:
            text = page.extract_text()
            if text:
                text_pages.append(text)
    full_text = "\n".join(text_pages)
    lines = [line.strip() for line in full_text.splitlines()]
    return "\n".join(line for line in lines if line)


def fetch_announcements_with_content(page_size: int = 5, page_num: int = 1,
                                     plate: str = "") -> list[dict]:
    """获取公告列表并同时提取每篇 PDF 正文。page_size 建议不超过 10。"""
    announcements = fetch_announcements(page_size=page_size, page_num=page_num, plate=plate)
    for i, ann in enumerate(announcements, 1):
        pdf_url = ann.get("pdf_url", "")
        if not pdf_url:
            ann["content"] = ""
            continue
        print(f"  [{i}/{len(announcements)}] 下载PDF: {ann['title'][:40]}...")
        try:
            ann["content"] = fetch_pdf_content(pdf_url)
        except Exception as e:
            print(f"    PDF 读取失败: {e}")
            ann["content"] = ""
        time.sleep(0.5)
    return announcements


# ──────────────────────────────────────────────
# 3. 大宗交易
# ──────────────────────────────────────────────
def fetch_block_trades(page_size: int = 20, page_num: int = 1,
                       trade_date: str = "") -> list[dict]:
    """
    获取大宗交易明细。
    trade_date: 可指定日期，格式 YYYY-MM-DD，空 = 最新交易日。
    """
    url = DATA20_BASE + "/ints/detail"
    payload: dict = {"pageSize": page_size, "pageNum": page_num}
    if trade_date:
        payload["tradeDate"] = trade_date

    hdrs = {**HEADERS, "Content-Type": "application/json"}
    resp = requests.post(url, json=payload, headers=hdrs, timeout=10)
    resp.raise_for_status()
    data = resp.json()

    results = []
    for rec in data.get("data", {}).get("records", []):
        results.append({
            "sec_code":   rec.get("SECCODE", ""),
            "sec_name":   rec.get("SECNAME", ""),
            "trade_date": rec.get("TRADEDATE", ""),
            "price":      rec.get("F004N"),      # 成交价格（元）
            "volume":     rec.get("F005N"),      # 成交量（万股）
            "amount":     rec.get("F006N"),      # 成交金额（万元）
            "buyer":      rec.get("F002V", ""),  # 买方营业部
            "seller":     rec.get("F003V", ""),  # 卖方营业部
        })
    return results


def fetch_block_trade_stats(page_size: int = 20, page_num: int = 1) -> list[dict]:
    """获取大宗交易统计（按股票汇总）。"""
    url = DATA20_BASE + "/ints/statistics"
    payload = {"pageSize": page_size, "pageNum": page_num}
    hdrs = {**HEADERS, "Content-Type": "application/json"}
    resp = requests.post(url, json=payload, headers=hdrs, timeout=10)
    resp.raise_for_status()
    data = resp.json()

    results = []
    for rec in data.get("data", {}).get("records", []):
        results.append({
            "sec_code":   rec.get("SECCODE", ""),
            "sec_name":   rec.get("SECNAME", ""),
            "trade_date": rec.get("TRADEDATE", ""),
            "deal_count": rec.get("F001N"),  # 成交笔数
            "discount":   rec.get("F002N"),  # 折溢价率(%)
        })
    return results


# ──────────────────────────────────────────────
# 4. 互动问答
# ──────────────────────────────────────────────
def fetch_interactions() -> list[dict]:
    """获取最新互动问答（上市公司与投资者的问答）。"""
    url = BASE + "/new/companyReplies/getAnswersList"
    resp = requests.get(url, headers=HEADERS, timeout=10)
    resp.raise_for_status()
    data = resp.json()

    results = []
    for item in data if isinstance(data, list) else []:
        results.append({
            "sec_code":    item.get("stockCode", ""),
            "sec_name":    item.get("shortName", ""),
            "question":    item.get("questionContent", ""),
            "answer":      item.get("answerContent", ""),
            "question_id": str(item.get("questionID", "")),
            "date":        str(item.get("rCreatedDate", ""))[:10],
            "detail_url":  item.get("qrDetailUrl", ""),
        })
    return results


# ──────────────────────────────────────────────
# 5. 首页 HTML 公告（服务端渲染）
# ──────────────────────────────────────────────
def fetch_index_html_announcements() -> list[dict]:
    """解析首页服务端渲染的公告表格（不含 PDF 内容）。"""
    resp = requests.get(BASE + "/new/index", headers=HEADERS, timeout=10)
    resp.encoding = "utf-8"
    soup = BeautifulSoup(resp.text, "html.parser")

    ann_table = soup.find("table")
    results = []
    if ann_table:
        rows = ann_table.find_all("tr")[1:]
        for row in rows:
            cells = [td.get_text(strip=True) for td in row.find_all("td")]
            if len(cells) >= 4:
                links = row.find_all("a")
                href = links[2].get("href", "") if len(links) > 2 else ""
                results.append({
                    "sec_code": cells[0],
                    "sec_name": cells[1],
                    "title":    cells[2],
                    "date":     cells[3],
                    "url":      BASE + href if href.startswith("/") else href,
                })
    return results


# ──────────────────────────────────────────────
# 主程序
# ──────────────────────────────────────────────
def main():
    result = {"crawled_at": datetime.datetime.now().isoformat()}

    # 1. 公告列表（含 PDF 正文）
    print("【1/4】抓取最新公告 + PDF 正文（前5条）...")
    announcements = fetch_announcements_with_content(page_size=5)
    result["announcements"] = announcements
    print(f"  获取 {len(announcements)} 条公告（含正文）")
    for a in announcements[:2]:
        print(f"  [{a['date']}] {a['sec_code']} {a['sec_name']} - {a['title']}")
        if a.get("content"):
            print(f"  正文预览: {a['content'][:120]}...")
    time.sleep(0.5)

    # 2. 大宗交易
    print("\n【2/4】抓取大宗交易明细...")
    block_trades = fetch_block_trades(page_size=20)
    result["block_trades"] = block_trades
    print(f"  获取 {len(block_trades)} 条")
    for t in block_trades[:3]:
        print(f"  [{t['trade_date']}] {t['sec_code']} {t['sec_name']} "
              f"价格={t['price']} 量={t['volume']}万股 额={t['amount']}万元")
    time.sleep(0.5)

    # 3. 互动问答
    print("\n【3/4】抓取互动问答...")
    interactions = fetch_interactions()
    result["interactions"] = interactions
    print(f"  获取 {len(interactions)} 条")
    for qa in interactions[:2]:
        print(f"  [{qa['date']}] {qa['sec_code']} {qa['sec_name']}")
        print(f"    问: {qa['question'][:60]}...")
        print(f"    答: {qa['answer'][:60]}...")
    time.sleep(0.5)

    # 4. 首页 HTML 公告
    print("\n【4/4】解析首页 HTML 公告...")
    html_anns = fetch_index_html_announcements()
    result["announcements_html"] = html_anns
    print(f"  解析 {len(html_anns)} 条")

    # 保存
    output_path = "cninfo_data.json"
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print(f"\n全部数据已保存至 {output_path}")
    print(f"  公告(含PDF): {len(result['announcements'])} 条")
    print(f"  大宗交易:    {len(result['block_trades'])} 条")
    print(f"  互动问答:    {len(result['interactions'])} 条")


if __name__ == "__main__":
    main()
