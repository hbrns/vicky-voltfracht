import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { loadConfig } from '../config/env.js';
import { OllamaClient } from './ollamaClient.js';

/**
 * CLI healthcheck: verifies Ollama reachability, model availability and
 * read access to WIKI_DOCS_DIR. Run with `npm run healthcheck`.
 */
async function main() {
  const config = loadConfig();
  const checks = [];

  // which code is this? compare with the [boot] line in journalctl of the unit
  try {
    const rev = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    checks.push([`code rev ${rev}`, true]);
  } catch {
    checks.push(['git rev available', false]);
  }

  const ollama = new OllamaClient({
    baseUrl: config.OLLAMA_BASE_URL,
    model: config.OLLAMA_MODEL,
    numCtx: config.OLLAMA_NUM_CTX,
  });

  try {
    const ok = await ollama.ping();
    checks.push(['Ollama reachable at ' + config.OLLAMA_BASE_URL, ok]);
    if (ok) {
      const has = await ollama.hasModel();
      checks.push([`Model "${config.OLLAMA_MODEL}" pulled locally`, has]);
    }
  } catch (err) {
    checks.push([`Ollama reachable at ${config.OLLAMA_BASE_URL}`, false, err.message]);
  }

  try {
    const abs = path.resolve(config.WIKI_DOCS_DIR);
    await access(abs, constants.R_OK);
    checks.push([`Read access to WIKI_DOCS_DIR ${abs}`, true]);
  } catch (err) {
    checks.push([`Read access to WIKI_DOCS_DIR ${config.WIKI_DOCS_DIR}`, false, err.message]);
  }

  let failed = 0;
  for (const [name, ok, detail] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failed += 1;
  }
  if (failed > 0) {
    console.error(`\n${failed} healthcheck(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll healthchecks passed.');
}

main().catch((err) => {
  console.error('Healthcheck error:', err.message);
  process.exit(1);
});
