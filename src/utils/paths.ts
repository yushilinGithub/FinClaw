import { join } from 'node:path';

const FINCLAW_DIR = '.finclaw';

export function getFinClawDir(): string {
  return FINCLAW_DIR;
}

export function finclawPath(...segments: string[]): string {
  return join(getFinClawDir(), ...segments);
}
