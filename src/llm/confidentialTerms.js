import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Redacts the terms listed in the gitignored `data/confidential-terms.txt`
 * (one per line, `#` comments) from proposal text before it is persisted.
 *
 * This file must contain NO term list at all — BASE_TERMS stays empty and no
 * term may ever be pasted into this repo (code, comments, tests, commit
 * messages). Audit before every commit: grep the worktree AND
 * `git log --all -p` for every term in the terms file, using the file itself
 * as the pattern source.
 */
const BASE_TERMS = [];

const EXTRA_TERMS_FILE = path.resolve('data/confidential-terms.txt');

export function loadConfidentialTerms(file = EXTRA_TERMS_FILE) {
  const terms = [...BASE_TERMS];
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#')) terms.push(t);
    }
  }
  return terms;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildPatterns(terms) {
  return terms.map((t) =>
    t.endsWith('*')
      ? new RegExp(escapeRe(t.slice(0, -1)) + '[A-Z0-9_]*', 'gi')
      : new RegExp(`\\b${escapeRe(t)}\\b`, 'gi'),
  );
}

/**
 * Replace every confidential term in `text` with [redacted].
 * @returns {{ text: string, hits: string[] }} redacted text + matched terms
 */
export function sanitizeText(text, terms = loadConfidentialTerms()) {
  const patterns = buildPatterns(terms);
  const hits = [];
  let out = text ?? '';
  for (let i = 0; i < patterns.length; i++) {
    const matches = out.match(patterns[i]);
    if (matches?.length) {
      hits.push(terms[i]);
      out = out.replace(patterns[i], '[redacted]');
    }
  }
  return { text: out, hits };
}

/**
 * Sanitize all free-text fields of a parsed proposal in place.
 * @returns {string[]} the confidential terms that were found (and redacted)
 */
export function sanitizeProposal(proposal, terms = loadConfidentialTerms()) {
  const hits = [];
  for (const field of ['summary', 'markdown_content', 'target_section']) {
    if (typeof proposal[field] === 'string') {
      const { text, hits: h } = sanitizeText(proposal[field], terms);
      proposal[field] = text;
      hits.push(...h);
    }
  }
  return [...new Set(hits)];
}
