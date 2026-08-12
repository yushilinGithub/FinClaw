
import json, os, re

def load_texts(code):
    text = ""
    for file in os.listdir("texts"):
        if file.startswith(code):
            with open(os.path.join("texts", file), "r", encoding="utf-8") as f:
                text += f.read() + "\n"
    return text

def analyze_candidate(code, name, text, base_signals):
    score = 0
    justification = []
    
    # 1. High-margin product growth
    margin_keywords = ['毛利率提升', '高附加值', '高端产品', '产品结构优化', '毛利率大幅增长', '高端化']
    margin_hits = [k for k in margin_keywords if k in text]
    if margin_hits:
        score += 15
        justification.append(f"High-margin growth: {', '.join(margin_hits)}")
    
    # 2. Quality of contracts
    contract_keywords = ['长期合同', '独家供应商', '头部客户', '战略大客户', '分期付款', '预付款']
    contract_hits = [k for k in contract_keywords if k in text]
    if contract_hits:
        score += 10
        justification.append(f"Quality contracts: {', '.join(contract_hits)}")
        
    contract_value = re.findall(r'(\d[\d,\.]*)\s*(?:亿元|亿人民币|亿)', text)
    if contract_value:
        try:
            max_val = max([float(v.replace(',', '')) for v in contract_value])
            if max_val >= 10:
                score += 10
                justification.append(f"Major contract value >= 10亿 ({max_val}亿)")
        except: pass

    # 3. Hidden gems / breakthroughs
    gem_keywords = ['卡脖子', '国产替代', '首次量产', '填补空白', '技术突破', '市占率第一', '市占率提升', '打破垄断', '唯一']
    gem_hits = [k for k in gem_keywords if k in text]
    if gem_hits:
        score += 20
        justification.append(f"Hidden gems/Breakthroughs: {', '.join(gem_hits)}")

    # 4. Recurring vs Non-recurring
    koufei_matches = re.findall(r'扣除非经常性损益后的净利润[^。\n]*?(?:增加|增长|上升)[^\d]*(\d+\.?\d*)\s*%', text)
    if koufei_matches:
        try:
            max_kf = max([float(p) for p in koufei_matches])
            if max_kf >= 100:
                score += 20
                justification.append(f"Strong recurring profit: 扣非净利润 YoY +{max_kf}%")
            elif max_kf >= 50:
                score += 15
                justification.append(f"Solid recurring profit: 扣非净利润 YoY +{max_kf}%")
            elif max_kf > 0:
                score += 5
                justification.append(f"Positive recurring profit: 扣非净利润 YoY +{max_kf}%")
        except: pass
    elif '主营业务盈利能力' in text or '主营业务利润' in text:
        score += 10
        justification.append("Core business profitability mentioned")

    non_recurring_keywords = ['非经常性损益主要系', '投资收益', '政府补助', '资产处置收益', '公允价值变动']
    nr_hits = [k for k in non_recurring_keywords if k in text]
    if nr_hits and not koufei_matches:
        score -= 15
        justification.append(f"Warning: Gains likely driven by non-recurring items ({', '.join(nr_hits[:2])})")

    # Turnaround
    if '扭亏为盈' in text or '由亏转盈' in text:
        score += 15
        justification.append("Loss-to-profit turnaround confirmed")

    # M&A / Asset restructuring
    ma_keywords = ['重大资产重组', '发行股份购买资产', '控制权变更']
    ma_hits = [k for k in ma_keywords if k in text]
    if ma_hits:
        score += 15
        justification.append(f"Major M&A/Restructuring: {', '.join(ma_hits)}")
        
    # Signals baseline
    if "业绩预增" in base_signals: score += 10
    if "重大合同" in base_signals or "中标" in base_signals: score += 10
    if "重大资产" in base_signals: score += 10

    # Ensure max 100
    score = min(score, 100)
    score = max(score, 0)
    
    if not justification:
        justification.append("Standard announcement, no exceptional NLP catalysts found.")

    return score, justification

def main():
    with open('candidates.json', 'r') as f:
        candidates = json.load(f)
        
    results = []
    for code, data in candidates.items():
        text = load_texts(code)
        if not text.strip():
            results.append({
                'code': code, 'name': data['name'], 'score': 0, 'justification': ['Failed to extract PDF text'],
                'signals': data['signals']
            })
            continue
            
        score, justification = analyze_candidate(code, data['name'], text, data['signals'])
        results.append({
            'code': code, 'name': data['name'], 'score': score, 'justification': justification,
            'signals': data['signals']
        })
        
    # Sort by score descending
    results.sort(key=lambda x: x['score'], reverse=True)
    
    with open("final_report.txt", "w", encoding="utf-8") as f:
        f.write("="*80 + "\n")
        f.write("LIMIT-UP PROBABILITY REPORT (DEEP-DIVE ANALYSIS)\n")
        f.write("="*80 + "\n\n")
        
        f.write("TOP 5 'MUST BUY' CANDIDATES\n")
        f.write("-" * 30 + "\n")
        for i, res in enumerate(results[:5]):
            f.write(f"#{i+1}. {res['code']} {res['name']} - Score: {res['score']}/100\n")
            f.write(f"   Base Signals: {', '.join(res['signals'])}\n")
            f.write(f"   Detailed Justification:\n")
            for j in res['justification']:
                f.write(f"     - {j}\n")
            f.write("\n")
            
        f.write("="*80 + "\n")
        f.write("FULL RANKING OF ALL 44 CANDIDATES\n")
        f.write("="*80 + "\n")
        f.write(f"{'Rank':<5} | {'Code':<8} | {'Name':<10} | {'Score':<5} | {'Key Driver'}\n")
        f.write("-" * 80 + "\n")
        for i, res in enumerate(results):
            driver = res['justification'][0] if res['justification'] else "None"
            if len(driver) > 45: driver = driver[:42] + "..."
            f.write(f"{i+1:<5} | {res['code']:<8} | {res['name']:<10} | {res['score']:<5} | {driver}\n")

if __name__ == "__main__":
    main()
