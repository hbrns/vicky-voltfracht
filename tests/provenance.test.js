import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { Router, detectStatusHint } from '../src/discord/router.js';
import { openDb } from '../src/storage/db.js';
import { Repository } from '../src/storage/repository.js';

const config = {
  DIRECT_WIKI_CHANNEL_IDS: ['111'],
  DEV_FILTERED_CHANNEL_IDS: ['222'],
  ROADMAP_CHANNEL_IDS: ['1554442576076079176'],
  GAME_DEV_USER_ID: 'dev1',
};

test('classifyChannel: roadmap wins over direct, dev-filtered needs dev author', () => {
  const r = new Router(config);
  assert.equal(r.classifyChannel('1554442576076079176'), 'roadmap');
  assert.equal(r.classifyChannel('111'), 'direct');
  assert.equal(r.classifyChannel('222', true), 'dev-filtered');
  assert.equal(r.classifyChannel('222', false), 'none');
  assert.equal(r.classifyChannel('999'), 'none');
});

test('route() returns channelKind and captures roadmap channel', () => {
  const r = new Router(config);
  const msg = {
    channel: { id: '1554442576076079176', isThread: () => false },
    author: { id: 'dev1', bot: false },
  };
  const d = r.route(msg);
  assert.equal(d.capture, true);
  assert.equal(d.channelKind, 'roadmap');
});

test('detectStatusHint: roadmap channel or planning phrasing', () => {
  assert.equal(detectStatusHint('anything', 'roadmap'), 'roadmap');
  assert.equal(detectStatusHint('Außerdem kann man später die LKWs am Depot laden', 'direct'), 'roadmap');
  assert.equal(detectStatusHint('**Roadmap Update** Dezember 2026', 'direct'), 'roadmap');
  assert.equal(detectStatusHint('0.21.129 released, bugfix shipped', 'direct'), null);
});

test('repository: provenance columns round-trip, duplicate detection, annotate', () => {
  const tmp = `/tmp/vicky-test-${process.pid}-${Date.now()}.db`;
  const db = openDb(tmp);
  const repo = new Repository(db);
  const id1 = repo.saveProposal({
    batchKey: '111:aaa',
    targetPage: 'de/index.md',
    targetSection: 'Roadmap',
    changeType: 'add',
    confidence: 0.9,
    isRelevant: true,
    summary: 's',
    markdownContent: 'm',
    sourceMessageIds: ['aaa'],
    model: 'test',
    aligned: true,
    sourceChannelId: '1554442576076079176',
    channelKind: 'roadmap',
    statusHint: 'roadmap',
    sourceIsDev: true,
    firstMessageId: 'aaa',
    contextMessageIds: ['bbb'],
    duplicateOf: null,
    sectionMismatch: false,
  });
  const row = repo.listProposals()[0];
  assert.equal(row.channel_kind, 'roadmap');
  assert.equal(row.status_hint, 'roadmap');
  assert.equal(row.source_channel_id, '1554442576076079176');
  assert.equal(row.source_is_dev, 1);

  // same page+section -> duplicate_of points at the open row
  assert.equal(repo.findOpenDuplicate('de/index.md', 'Roadmap'), id1);
  assert.equal(repo.findOpenDuplicate('de/index.md', 'Other'), null);
  assert.equal(repo.findOpenDuplicate('de/index.md', null), null);

  const id2 = repo.saveProposal({
    batchKey: '111:ccc', targetPage: 'de/index.md', targetSection: 'Roadmap',
    changeType: 'update', confidence: 0.8, isRelevant: true, summary: 's2',
    markdownContent: 'm2', sourceMessageIds: ['ccc'], duplicateOf: repo.findOpenDuplicate('de/index.md', 'Roadmap'),
  });
  assert.equal(repo.listProposals().find((r) => r.id === id2).duplicate_of, id1);

  // annotate changes only the note
  repo.setProposalStatus(id1, 'applied', 'orig');
  const before = repo.listProposals().find((r) => r.id === id1);
  assert.equal(repo.annotateProposal(id1, 'ROADMAP -> references/roadmap.md'), true);
  const after = repo.listProposals().find((r) => r.id === id1);
  assert.equal(after.reviewer_note, 'ROADMAP -> references/roadmap.md');
  assert.equal(after.status, 'applied');
  assert.equal(after.reviewed_at, before.reviewed_at);
  db.close();
  try { unlinkSync(tmp); } catch {}
});

test('backfillProvenance recovers channel from batch_key and flags roadmap', () => {
  const tmp = `/tmp/vicky-test-${process.pid}-${Date.now()}-2.db`;
  const db = openDb(tmp);
  const repo = new Repository(db);
  repo.saveMessage({
    id: '999', channelId: '1554442576076079176', threadId: null, guildId: 'g',
    authorId: 'dev1', authorUsername: 'sgio.app',
    content: '**Roadmap Update** Dezember 2026: 0.23 ...', createdAt: 1,
    editedAt: null, isBot: false, isDev: true, ingestedVia: 'live',
  });
  const id = repo.saveProposal({
    batchKey: '1554442576076079176:999',
    targetPage: 'de/economy/fair-play.md', targetSection: null, changeType: 'update',
    confidence: 0.9, isRelevant: true, summary: 'city influence roadmap', markdownContent: 'm',
    sourceMessageIds: ['999'],
  });
  // simulate a pre-migration row: wipe the new columns
  db.prepare("UPDATE wiki_proposals SET source_channel_id=NULL, first_message_id=NULL, channel_kind=NULL, source_is_dev=NULL, status_hint=NULL WHERE id=?").run(id);
  const n = repo.backfillProvenance({
    roadmapIds: ['1554442576076079176'], directIds: ['111'], devFilteredIds: ['222'],
    detectHint: detectStatusHint,
  });
  assert.equal(n, 1);
  const row = repo.listProposals().find((r) => r.id === id);
  assert.equal(row.source_channel_id, '1554442576076079176');
  assert.equal(row.first_message_id, '999');
  assert.equal(row.channel_kind, 'roadmap');
  assert.equal(row.source_is_dev, 1);
  assert.equal(row.status_hint, 'roadmap');
  db.close();
  try { unlinkSync(tmp); } catch {}
});

test('repository: contextBefore returns preceding captured messages, oldest-first, per channel/thread', () => {
  const tmp = `/tmp/vicky-test-${process.pid}-${Date.now()}.db`;
  const db = openDb(tmp);
  const repo = new Repository(db);
  const base = 1700000000000;
  const msg = (id, channelId, threadId, createdAt, content, username = 'alice') => ({
    id, channelId, threadId, guildId: 'g', authorId: 'u-' + username, authorUsername: username,
    content, createdAt, editedAt: null, isBot: false, isDev: username === 'dev1',
    contextJson: null, ingestedVia: 'live',
  });
  repo.saveMessage(msg('100', '222', null, base, 'frage eins'));
  repo.saveMessage(msg('101', '222', null, base + 1000, 'antwort', 'dev1'));
  repo.saveMessage(msg('102', '222', 'thr1', base + 1500, 'thread-frage'));
  repo.saveMessage(msg('103', '999', null, base + 2000, 'anderer channel'));
  repo.saveMessage(msg('104', '222', null, base + 3000, 'batch-start'));

  const ctx = repo.contextBefore({ channelId: '222', threadId: null, beforeCreatedAt: base + 3000, limit: 3 });
  assert.deepEqual(ctx.map((c) => c.id), ['100', '101']); // oldest-first, other channel/thread excluded
  assert.equal(ctx[1].author, 'dev1');
  assert.equal(ctx[1].createdAt, base + 1000);

  const threadCtx = repo.contextBefore({ channelId: '222', threadId: 'thr1', beforeCreatedAt: base + 3000, limit: 3 });
  assert.deepEqual(threadCtx.map((c) => c.id), ['102']);

  const limited = repo.contextBefore({ channelId: '222', threadId: null, beforeCreatedAt: base + 3000, limit: 1 });
  assert.deepEqual(limited.map((c) => c.id), ['101']); // only the newest preceding message
  db.close();
  unlinkSync(tmp);
});
