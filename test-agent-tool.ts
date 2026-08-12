/**
 * Test script for the Agent tool.
 * Usage: bun run test-agent-tool.ts
 *
 * Spawns the market-scanner agent and prints its output.
 */

import 'dotenv/config';
import { createAgentTool } from './src/tools/agent-tool.js';

const MODEL = process.env.DEEPSEEK_API_BASE
  ? 'deepseek-chat'
  : 'deepseek-chat';

console.log('=== Agent Tool Test ===');
console.log(`Model: ${MODEL}`);
console.log('Spawning: market-scanner\n');

const tool = createAgentTool(MODEL);

const result = await tool.invoke(
  {
    subagent_type: 'market-scanner',
    prompt: 'Scan the A-share market. No policy_context available — proceed with fund flow data only.',
    description: 'market scan test',
  },
  {
    metadata: {
      onProgress: (msg: string) => console.log(`[progress] ${msg}`),
    },
  },
);

console.log('\n=== RESULT ===\n');
console.log(result);
