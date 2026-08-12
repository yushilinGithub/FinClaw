"""
巨潮资讯网 - 有增长潜力公司筛选器
URL: https://www.cninfo.com.cn/new/index

筛选逻辑：从近期公告中识别以下增长信号：
  1. 业绩预增 / 扭亏为盈       → 盈利改善
  2. 重大合同签署               → 订单驱动增长
  3. 股权激励计划               → 管理层看好未来
  4. 控股股东 / 高管增持        → 大股东真金白银看涨
  5. 股份回购                   → 公司认为股价低估
  6. 中标公告                   → 业务拓展
  7. 新产品 / 技术突破          → 创新驱动

依赖：pip install requests beautifulsoup4 pdfplumber
"""

import re
import io
import time
import datetime
import json
import requests
import pdfplumber
from collections import defaultdict

BASE    = "https://www.cninfo.com.cn"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Referer": "https://www.cninfo.com.cn/new/index",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "X-Requested-With": "XMLHttpRequest",
}

# 增长信号关键词配置
# key = 信号名, value = (搜索关键词, 权重分, 说明)
GROWTH_SIGNALS: dict[str, tuple[str, int, str]] = {
    "业绩预增":   ("业绩预增",        5, "一季报/中报/年报预期大幅增长"),
    "扭亏为盈":   ("扭亏",            5, "由亏转盈，基本面反转"),
    "重大合同":   ("重大合同",        4, "签署大额订单，收入有保障"),
    "股权激励":   ("股权激励计划",    3, "管理层利益绑定，看好长期发展"),
    "控股股东增持": ("增持计划",      4, "大股东用真金白银表态"),
    "高管增持":   ("董事增持",        3, "核心管理层增持"),
    "股份回购":   ("回购股份",        3, "公司认为股价被低估"),
    "中标":       ("中标",            3, "新订单落地"),
    "新产品":     ("新产品",          2, "产品线扩张"),
    "战略合作":   ("战略合作协议",    2, "外延扩张/生态绑定"),
    "定增":       ("非公开发行",      2, "融资扩产，看好未来"),
}


def clean_html(s: str) -> str:
    """去除 HTML 标签（接口返回的标题含 <em> 高亮标签）"""
    return re.sub(r"<[^>]+>", "", s or "")


def fetch_signal_announcements(keyword: str, date_range: str,
                                page_size: int = 30) -> list[dict]:
    """按关键词搜索近期公告，返回公告列表"""
    resp = requests.post(
        BASE + "/new/hisAnnouncement/query",
        data={
            "stock":      "",
            "tabName":    "fulltext",
            "pageSize":   page_size,
            "pageNum":    1,
            "column":     "",
            "category":   "",
            "plate":      "",
            "seDate":     date_range,
            "searchkey":  keyword,
            "secid":      "",
            "sortName":   "",
            "sortType":   "",
            "isHLtitle":  "true",
        },
        headers=HEADERS,
        timeout=12,
    )
    resp.raise_for_status()
    data = resp.json()
    return data.get("announcements") or []


def fetch_pdf_content(pdf_url: str, max_pages: int = 5) -> str:
    """下载公告 PDF，提取前 N 页文字"""
    try:
        resp = requests.get(pdf_url, headers=HEADERS, timeout=20)
        resp.raise_for_status()
        pages = []
        with pdfplumber.open(io.BytesIO(resp.content)) as pdf:
            for page in pdf.pages[:max_pages]:
                text = page.extract_text()
                if text:
                    pages.append(text)
        full = "\n".join(pages)
        lines = [l.strip() for l in full.splitlines()]
        return "\n".join(l for l in lines if l)
    except Exception as e:
        return f"[PDF读取失败: {e}]"


def screen_growth_companies(
    days: int = 7,
    min_score: int = 3,
    fetch_pdf: bool = False,
) -> list[dict]:
    """
    主筛选函数。

    参数：
      days      - 回溯天数，默认近7天
      min_score - 最低综合得分（命中越多信号分越高）
      fetch_pdf - 是否下载 PDF 获取公告正文（慢，默认关闭）

    返回：
      按综合得分降序排列的公司列表，每条含：
        sec_code, sec_name, score, signals(命中信号列表),
        announcements(公告详情列表)
    """
    today = datetime.date.today()
    start = today - datetime.timedelta(days=days)
    date_range = f"{start.strftime('%Y-%m-%d')}~{today.strftime('%Y-%m-%d')}"
    print(f"筛选区间：{date_range}\n")

    # 收集每家公司命中的信号
    company_map: dict[str, dict] = {}  # sec_code -> company info

    for signal_name, (keyword, weight, desc) in GROWTH_SIGNALS.items():
        print(f"  搜索信号「{signal_name}」（关键词: {keyword}）...")
        try:
            anns = fetch_signal_announcements(keyword, date_range, page_size=50)
        except Exception as e:
            print(f"    失败: {e}")
            time.sleep(1)
            continue

        for ann in anns:
            sec_code = ann.get("secCode", "")
            sec_name = ann.get("secName", "")
            if not sec_code or not sec_name:
                continue

            # 排除港股（代码纯数字且5位）、债券等非A股
            if len(sec_code) != 6:
                continue
            # 排除 ST/*ST
            if "ST" in sec_name:
                continue

            ts = ann.get("announcementTime", 0) / 1000
            date_str = datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d") if ts else ""
            adj_url = ann.get("adjunctUrl", "")
            pdf_url = f"https://static.cninfo.com.cn/{adj_url}" if adj_url else ""
            title = clean_html(ann.get("announcementTitle", ""))

            if sec_code not in company_map:
                company_map[sec_code] = {
                    "sec_code":      sec_code,
                    "sec_name":      sec_name,
                    "score":         0,
                    "signals":       [],
                    "announcements": [],
                }

            c = company_map[sec_code]
            # 同一信号只计一次分
            signal_names = [s["signal"] for s in c["signals"]]
            if signal_name not in signal_names:
                c["score"] += weight
                c["signals"].append({
                    "signal": signal_name,
                    "weight": weight,
                    "desc":   desc,
                })

            ann_record = {
                "signal":  signal_name,
                "title":   title,
                "date":    date_str,
                "pdf_url": pdf_url,
            }

            # 可选：下载 PDF 正文
            if fetch_pdf and pdf_url:
                print(f"    下载PDF: {title[:35]}...")
                ann_record["content"] = fetch_pdf_content(pdf_url)
                time.sleep(0.5)

            c["announcements"].append(ann_record)

        time.sleep(0.8)  # 避免请求过快

    # 过滤低分、排序
    results = [c for c in company_map.values() if c["score"] >= min_score]
    results.sort(key=lambda x: (-x["score"], x["sec_code"]))

    return results


def print_report(companies: list[dict]) -> None:
    """打印筛选报告"""
    print("\n" + "=" * 60)
    print(f"  增长潜力公司筛选报告  共 {len(companies)} 家")
    print("=" * 60)

    for i, c in enumerate(companies, 1):
        signals_str = " / ".join(
            f"{s['signal']}(+{s['weight']})" for s in c["signals"]
        )
        print(f"\n【{i}】{c['sec_code']} {c['sec_name']}  综合得分: {c['score']}")
        print(f"  命中信号: {signals_str}")
        print(f"  近期公告({len(c['announcements'])}条):")
        for ann in c["announcements"][:3]:
            print(f"    [{ann['date']}][{ann['signal']}] {ann['title']}")
            if ann.get("content"):
                print(f"    正文: {ann['content'][:100]}...")

    print("\n" + "=" * 60)


def main():
    import argparse
    parser = argparse.ArgumentParser(description="巨潮资讯 - 增长潜力公司筛选器")
    parser.add_argument("--days",      type=int,  default=7,     help="回溯天数（默认7天）")
    parser.add_argument("--min-score", type=int,  default=3,     help="最低综合得分（默认3）")
    parser.add_argument("--pdf",       action="store_true",      help="下载PDF获取公告正文")
    parser.add_argument("--output",    type=str,  default="growth_companies.json", help="输出文件名")
    args = parser.parse_args()

    print(f"开始筛选（回溯{args.days}天 / 最低得分{args.min_score}）...\n")
    companies = screen_growth_companies(
        days=args.days,
        min_score=args.min_score,
        fetch_pdf=args.pdf,
    )

    print_report(companies)

    output = {
        "generated_at": datetime.datetime.now().isoformat(),
        "params": {"days": args.days, "min_score": args.min_score},
        "total": len(companies),
        "companies": companies,
    }
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(output, f, ensure_ascii=False, indent=2)

    print(f"\n结果已保存至 {args.output}")


if __name__ == "__main__":
    main()
