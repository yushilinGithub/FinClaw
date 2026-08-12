#!/usr/bin/env bun
import { config } from 'dotenv';
import { runCli } from './cli.js';
import { ensureCache as ensureSinaOidCache } from './tools/finance/sina-oid-cache.js';

// Load environment variables
config({ quiet: true });

// Warm Sina OID cache at startup so the first stock lookup doesn't pay the
// rebuild cost (and isn't stranded if that one network attempt happens to fail).
void ensureSinaOidCache();

await runCli();
