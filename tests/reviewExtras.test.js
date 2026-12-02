import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { sanitizeText, sanitizeProposal, loadConfidentialTerms } from '../src/llm/confidentialTerms.js';
import { contentOverlap } from '../src/llm/proposalGenerator.js';
import { needsMirror } from '../src/discord/router.js';
import { parseArgs } from '../src/cli/proposeBacklog.js';
import { openDb } from '../src/storage/db.js';
import { Repository } from '../src/storage/repository.js';

test('sanitizeText redacts confidential terms and reports hits (fake terms — real ones live in the gitignored terms file)', () => {
  const terms = ['XMSG_*', 'secretField', 'err_code', 'capfile'];
  const { text, hits } = sanitizeText('something XMSG_ADD in netlog; secretField=3; err_code here, capfile file', terms);
  assert.ok(!/XMSG_ADD|secretField|err_code|capfile/i.test(text));
  assert.ok(text.includes('[redacted]'));
  assert.ok(hits.includes('XMSG_*'));
  assert.ok(hits.includes('err_code'));
});

test('sanitizeText loads extra terms from the gitignored terms file', () => {
  const { writeFileSync, unlinkSync } = require('node:fs');
  const tmp = `/tmp/vicky-terms-${process.pid}.txt`;
  writeFileSync(tmp, '# comment\nSECRETNAME\n');
  const { text, hits } = sanitizeText('leaked SECRETNAME here', ['capfile', ...loadConfidentialTerms(tmp)]);
  assert.equal(text, 'leaked [redacted] here');
  assert.ok(hits.includes('SECRETNAME'));
  unlinkSync(tmp);
});

test('sanitizeText leaves public vocabulary alone (sharding is documented)', () => {
  const { text, hits } = sanitizeText('Sharding verteilt die Last auf zwei Shards — changelog 0.21');
  assert.equal(text, 'Sharding verteilt die Last auf zwei Shards — changelog 0.21');
  assert.deepEqual(hits, []);
});

test('sanitizeProposal redacts summary/markdown/section and returns hits', () => {
  const p = { summary: 'uses secretField', markdown_content: 'XMSG_FULL msg', target_section: 'ok' };
  const hits = sanitizeProposal(p, ['secretField', 'XMSG_*']);
  assert.equal(p.summary, 'uses [redacted]');
  assert.equal(p.markdown_content, '[redacted] msg');
  assert.deepEqual(hits.sort(), ['XMSG_*', 'secretField']);
});

test('contentOverlap: identical-ish text scores high, unrelated scores ~0', () => {
  const a = 'Der Leiter kann die Führung abgeben und ein Mitglied wird neuer Leiter nach dreißig Tagen Inaktivität';
  assert.ok(contentOverlap(a, a + ' zusätzlicher Satz am Ende') > 0.5);
  assert.ok(contentOverlap(a, 'Ganz anderer Inhalt über Ladesäulen und Wetter') < 0.1);
  assert.equal(contentOverlap('', 'x'), 0);
});

test('needsMirror: de page with en counterpart flags, one-sided does not', () => {
  const paths = ['de/index.md', 'en/index.md', 'de/mechanics/tour-queue.md'];
  assert.equal(needsMirror('de/index.md', paths), true);
  assert.equal(needsMirror('en/index.md', paths), true);
  assert.equal(needsMirror('de/mechanics/tour-queue.md', paths), false);
  assert.equal(needsMirror('roadmap.md', paths), false);
});

test('proposeBacklog parseArgs: flags, --since validation, unknown arg throws', () => {
  const a = parseArgs(['--limit', '5', '--channel', '123', '--since', '2026-12-01', '--dry-run']);
  assert.deepEqual(a, { limit: 5, channel: '123', since: '2026-12-01', dryRun: true });
  assert.throws(() => parseArgs(['--since', 'not-a-date']), /Invalid --since/);
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
});

test('repository: new columns round-trip; duplicate_of points at chain root', () => {
  const tmp = `/tmp/vicky-test-${process.pid}-${Date.now()}.db`;
  const db = openDb(tmp);
  const repo = new Repository(db);
  const base = { batchKey: '1:a', targetPage: 'de/index.md', targetSection: 'S', changeType: 'add', confidence: 0.9, isRelevant: true, summary: 's', markdownContent: 'm', sourceMessageIds: ['a'] };
  const id1 = repo.saveProposal({ ...base, confidentialHits: ['XMSG_*'], needsMirror: true, contentOverlap: 0.72 });
  const row = repo.listProposals().find((r) => r.id === id1);
  assert.equal(row.confidential_hits, '["XMSG_*"]');
  assert.equal(row.needs_mirror, 1);
  assert.equal(row.content_overlap, 0.72);

  const id2 = repo.saveProposal({ ...base, batchKey: '1:b', duplicateOf: repo.findOpenDuplicate('de/index.md', 'S') });
  const id3 = repo.saveProposal({ ...base, batchKey: '1:c', duplicateOf: repo.findOpenDuplicate('de/index.md', 'S') });
  assert.equal(id2 && repo.listProposals().find((r) => r.id === id2).duplicate_of, id1);
  assert.equal(repo.listProposals().find((r) => r.id === id3).duplicate_of, id1); // root, not id2

  // retarget clears section and sets aligned
  assert.equal(repo.retargetProposal(id1, 'de/references/roadmap.md', true), true);
  const rt = repo.listProposals().find((r) => r.id === id1);
  assert.equal(rt.target_page, 'de/references/roadmap.md');
  assert.equal(rt.target_section, null);
  assert.equal(rt.aligned, 1);
  db.close();
  unlinkSync(tmp);
});
