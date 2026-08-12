import 'dotenv/config';
import { Agent } from './src/agent/agent.js';
import { logger } from './src/utils/logger.js';

// Set logger to info to see what's going on
logger.level = 'info';

async function main() {
  const query = "Stock selection: find 7-12 high-conviction stocks across A-shares";
  console.log(`\n🚀 Starting Stock Selection Pipeline for: "${query}"\n`);

  const agent = await Agent.create({
    model: process.env.DEEPSEEK_API_BASE ? 'deepseek-chat' : 'gpt-4o', // Fallback to gpt-4o if no deepseek base
    maxIterations: 10,
  });

  for await (const event of agent.run(query)) {
    switch (event.type) {
      case 'answer_token':
        process.stdout.write(event.token);
        break;
      case 'tool_start':
        console.log(`\n🛠️  [Tool] ${event.tool} (${JSON.stringify(event.args)})`);
        break;
      case 'tool_progress':
        console.log(`  ⏳ ${event.message}`);
        break;
      case 'tool_end':
        console.log(`✅ [Tool] ${event.tool} completed (${event.duration}ms)`);
        break;
      case 'tool_error':
        console.log(`❌ [Tool] ${event.tool} error: ${event.error}`);
        break;
      case 'thinking':
        console.log(`\n💭 Thinking: ${event.message}`);
        break;
      case 'done':
        console.log('\n\n🏁 Pipeline Complete!');
        if (event.answer) {
           console.log('\nFinal Answer:\n', event.answer);
        }
        break;
    }
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
