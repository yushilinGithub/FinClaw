import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { api } from './api.js';
import { formatToolResult } from '../types.js';

// get_stock_price + get_stock_prices removed — Financial Datasets is US-only,
// so every A-share lookup (e.g. 600519, 002475) returned 400 Bad Request.
// Use get_sina_stock_info instead — it covers CN / HK / US in one call.

export const getStockTickers = new DynamicStructuredTool({
  name: 'get_available_stock_tickers',
  description: 'Retrieves the list of available stock tickers that can be used with the stock price tools.',
  schema: z.object({}),
  func: async () => {
    const { data, url } = await api.get('/prices/snapshot/tickers/', {});
    return formatToolResult(data.tickers || [], [url]);
  },
});
