import { appendFileSync } from 'fs';
import { join } from 'path';
import { getAgentName } from './agent-context.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogEntry {
  id: string;
  level: LogLevel;
  message: string;
  timestamp: Date;
  data?: unknown;
}

type LogSubscriber = (logs: LogEntry[]) => void;

const LOG_FILE = join(process.cwd(), 'finclaw.log');

class DebugLogger {
  private logs: LogEntry[] = [];
  private subscribers: Set<LogSubscriber> = new Set();
  private maxLogs = 50;

  private emit() {
    this.subscribers.forEach(fn => fn([...this.logs]));
  }

  private writeToFile(entry: LogEntry) {
    try {
      const dataStr = entry.data !== undefined ? ' ' + JSON.stringify(entry.data) : '';
      const cst = new Date(entry.timestamp.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
      const line = `[${cst}] [${entry.level.toUpperCase()}] ${entry.message}${dataStr}\n`;
      appendFileSync(LOG_FILE, line);
    } catch {
      // ignore file write errors so logging never crashes the app
    }
  }

  private add(level: LogLevel, message: string, data?: unknown) {
    const agentName = getAgentName();
    const prefixedMessage = agentName !== 'main' ? `[${agentName}] ${message}` : message;
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      level,
      message: prefixedMessage,
      timestamp: new Date(),
      data,
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(-this.maxLogs);
    }
    this.writeToFile(entry);
    this.emit();
  }

  debug(message: string, data?: unknown) {
    this.add('debug', message, data);
  }

  info(message: string, data?: unknown) {
    this.add('info', message, data);
  }

  warn(message: string, data?: unknown) {
    this.add('warn', message, data);
  }

  error(message: string, data?: unknown) {
    this.add('error', message, data);
  }

  subscribe(fn: LogSubscriber): () => void {
    this.subscribers.add(fn);
    fn([...this.logs]); // Send current logs immediately
    return () => this.subscribers.delete(fn);
  }

  clear() {
    this.logs = [];
    this.emit();
  }
}

// Singleton instance
export const logger = new DebugLogger();
export type { LogEntry, LogLevel };
