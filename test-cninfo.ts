import 'dotenv/config';
import { cninfoAnnouncementsTool } from './src/tools/finance/cninfo-announcements.js';
import { webFetchTool } from './src/tools/fetch/web-fetch.js';

// ── helpers ───────────────────────────────────────────────────────────────────

function section(title: string) {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  ${title}`);
  console.log('─'.repeat(60));
}

function print(raw: string) {
  try {
    const parsed = JSON.parse(raw);
    // formatToolResult wraps output in { data: { text, structured } }
    const payload = parsed?.data ?? parsed;
    if (payload?.text) {
      console.log(payload.text);
    } else {
      console.log(JSON.stringify(payload, null, 2));
    }
  } catch {
    console.log(raw);
  }
}

// ── Test 1: recent filings for a known stock (Moutai) ────────────────────────

section('Test 1 — recent filings: 中信证券 sh600030 (last 30 days)');
const t1 = await cninfoAnnouncementsTool.invoke({
  code:      'sh600030',
  mode:      'recent',
  days_back: 30,
  page_size: 10,
});
print(t1);

// ── Test 2: annual report filing ──────────────────────────────────────────────

section('Test 2 — annual report: 比亚迪 sz002594');
const t2 = await cninfoAnnouncementsTool.invoke({
  code:        'sz002594',
  mode:        'filings',
  report_type: 'annual',
  days_back:   400,
  page_size:   5,
});
print(t2);

// ── Test 3: pledge risk search ────────────────────────────────────────────────

section('Test 3 — pledge search (质押): 隆基绿能 sh601012 (180 days)');
const t3 = await cninfoAnnouncementsTool.invoke({
  code:      'sh601012',
  mode:      'search',
  keyword:   '质押',
  days_back: 180,
  page_size: 20,
});
print(t3);

// ── Test 4: insider selling search ───────────────────────────────────────────

section('Test 4 — insider selling (减持): 宁德时代 sz300750 (90 days)');
const t4 = await cninfoAnnouncementsTool.invoke({
  code:      'sz300750',
  mode:      'search',
  keyword:   '减持',
  days_back: 90,
  page_size: 20,
});
print(t4);

// ── Test 5: insider buying search (conviction signal) ────────────────────────

section('Test 5 — insider buying (增持): 格力电器 sz000651 (90 days)');
const t5 = await cninfoAnnouncementsTool.invoke({
  code:      'sz000651',
  mode:      'search',
  keyword:   '增持',
  days_back: 90,
  page_size: 20,
});
print(t5);

// ── Test 6: equity incentive plan ────────────────────────────────────────────

section('Test 6 — equity incentive (股权激励): 海康威视 sz002415 (180 days)');
const t6 = await cninfoAnnouncementsTool.invoke({
  code:      'sz002415',
  mode:      'search',
  keyword:   '股权激励',
  days_back: 180,
  page_size: 10,
});
print(t6);

// ── Test 7: market-wide insider buying scan ───────────────────────────────────

section('Test 7 — market scan (增持): all A-shares, last 14 days');
const t7 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '增持',
  days_back: 14,
  page_size: 30,
});
print(t7);

// ── Test 8: market-wide profit upgrade scan ───────────────────────────────────

section('Test 8 — market scan (业绩预增): all A-shares, last 30 days');
const t8 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '业绩预增',
  days_back: 30,
  page_size: 20,
});
print(t8);

// ── Test 9: market-wide equity incentive scan ─────────────────────────────────

section('Test 9 — market scan (股权激励): all A-shares, last 30 days');
const t9 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '股权激励',
  days_back: 30,
  page_size: 20,
});
print(t9);

// ── Test 10: PDF two-call strategy — 中信证券 Q1 flash report (small PDF) ──────

section('Test 10a — PDF: 中信证券 Q1 2026 flash report (small, 1 call sufficient)');
const t10a = await webFetchTool.invoke({
  url:           'http://static.cninfo.com.cn/finalpage/2026-04-10/1225087115.PDF',
  pdf_page_start: 1,
  pdf_page_end:   10,
  maxChars:       8000,
});
const p10a = JSON.parse(t10a)?.data ?? JSON.parse(t10a);
console.log(`extractor: ${p10a.extractor}  |  total pages: ${p10a.pdf_total_pages}  |  truncated: ${p10a.truncated}`);
console.log((p10a.text ?? '').slice(0, 5000));

section('Test 10b — PDF: 比亚迪 2025 annual report — Call 4a (front matter, pages 1-50)');
const BYD_PDF = 'http://static.cninfo.com.cn/finalpage/2026-03-28/1225045351.PDF';
const t10b = await webFetchTool.invoke({
  url:           BYD_PDF,
  pdf_page_start: 1,
  pdf_page_end:   50,
  maxChars:       12000,
});
const p10b = JSON.parse(t10b)?.data ?? JSON.parse(t10b);
const totalPages = p10b.pdf_total_pages as number;
console.log(`extractor: ${p10b.extractor}  |  total pages: ${totalPages}  |  truncated: ${p10b.truncated}`);
console.log((p10b.text ?? '').slice(0, 800));

// Agent computes: financial statements start ~35% into the report
const segStart = Math.round(totalPages * 0.35);
const segEnd   = segStart + 40;
section(`Test 10c — PDF: 比亚迪 2025 annual report — Call 4b (financial statements, pages ${segStart}-${segEnd})`);
const t10c = await webFetchTool.invoke({
  url:           BYD_PDF,
  pdf_page_start: segStart,
  pdf_page_end:   segEnd,
  maxChars:       12000,
});
const p10c = JSON.parse(t10c)?.data ?? JSON.parse(t10c);
console.log(`extractor: ${p10c.extractor}  |  truncated: ${p10c.truncated}`);
console.log((p10c.text ?? '').slice(0, 1500));

// ── Test 11: market-wide 业绩快报 scan ────────────────────────────────────────

section('Test 11 — market scan (业绩快报): all A-shares, last 14 days');
const t11 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '业绩快报',
  days_back: 14,
  page_size: 50,
});
print(t11);

// ── Test 12: 业绩快报 extended window (60 days) — check if outside earnings season ──

section('Test 12 — market scan (业绩快报): all A-shares, last 60 days (extended)');
const t12 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '业绩快报',
  days_back: 60,
  page_size: 50,
});
print(t12);

// ── Test 13: 业绩预告 scan — check direction distribution ────────────────────

section('Test 13 — market scan (业绩预告): all A-shares, last 30 days');
const t13 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '业绩预告',
  days_back: 30,
  page_size: 50,
});
print(t13);

// ── Test 14: 扭亏为盈 scan — check if in season ──────────────────────────────

section('Test 14 — market scan (扭亏为盈): all A-shares, last 60 days');
const t14 = await cninfoAnnouncementsTool.invoke({
  mode:      'market_scan',
  keyword:   '扭亏为盈',
  days_back: 60,
  page_size: 30,
});
print(t14);

console.log('\n✓ All tests complete.');
