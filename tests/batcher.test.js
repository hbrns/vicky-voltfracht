import test from 'node:test';
import assert from 'node:assert/strict';
import { Batcher, PROMPT_CHAR_BUDGET } from '../src/discord/batcher.js';

const msg = (id, authorId, channelId, createdAt, content = 'x') => ({
  id, authorId, channelId, threadId: null, content, createdAt,
});

test('groups consecutive same-author messages within the window', () => {
  const b = new Batcher(7);
  const t0 = 1_000_000;
  const msgs = [
    msg('1', 'a', 'c', t0),
    msg('2', 'a', 'c', t0 + 60_000), // 1 min later: same batch
    msg('3', 'a', 'c', t0 + 9 * 60_000), // 8 min after msg2: new batch
    msg('4', 'b', 'c', t0 + 10 * 60_000), // different author: new batch
  ];
  const batches = b.batch(msgs);
  assert.equal(batches.length, 3);
  assert.deepEqual(batches[0].map((m) => m.id), ['1', '2']);
});

test('fitBudget truncates excerpts to the char budget', () => {
  const b = new Batcher(7);
  const batch = [msg('1', 'a', 'c', 0, 'y'.repeat(9_500))];
  const matches = [
    { relPath: 'a.md', excerpt: 'e'.repeat(2_000) },
    { relPath: 'b.md', excerpt: 'e'.repeat(2_000) },
  ];
  const { wikiMatches } = b.fitBudget(batch, matches);
  const total = 9_500 + wikiMatches.reduce((s, m) => s + m.excerpt.length, 0);
  assert.ok(total <= PROMPT_CHAR_BUDGET);
  assert.ok(wikiMatches.length >= 1);
});
