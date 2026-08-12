import 'dotenv/config';
import { getSinaStockInfo } from './src/tools/finance/sina-stock.js';

async function main() {
  const candidates = ['sh600111', 'sz000682', 'sz001217', 'sh603929'];
  const result = await getSinaStockInfo.func({
    symbols: candidates,
    start_date: '2026-01-01'
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch(console.error);
