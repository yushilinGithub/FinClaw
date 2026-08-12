import 'dotenv/config';
import { eastmoneyScreener } from './src/tools/finance/eastmoney-screener.js';

console.log('Testing eastmoney_screener — sectors mode (industry, top 10 by fund flow)\n');

const result = await eastmoneyScreener.invoke({
  mode: 'sectors',
  sector_type: 'industry',
  limit: 10,
});

console.log(result);
