import test from 'node:test';
import assert from 'node:assert/strict';
import { Router, resolveTargetPage } from '../src/discord/router.js';

const config = {
  DIRECT_WIKI_CHANNEL_IDS: ['direct-1'],
  DEV_FILTERED_CHANNEL_IDS: ['dev-1'],
  GAME_DEV_USER_ID: 'dev-user',
  GAME_DEV_USERNAME: 'sgio.app',
  CONTEXT_MESSAGES_BEFORE: 3,
};

const msg = (channelId, authorId, { bot = false, parentId = null } = {}) => ({
  author: { id: authorId, bot },
  channel: { id: channelId, parentId, isThread: () => parentId !== null },
});

test('direct channel captures non-bot messages', () => {
  const r = new Router(config);
  const d = r.route(msg('direct-1', 'someone'));
  assert.equal(d.capture, true);
  assert.equal(d.reason, 'direct-channel');
});

test('bots are excluded', () => {
  const r = new Router(config);
  assert.equal(r.route(msg('direct-1', 'bot-1', { bot: true })).capture, false);
});

test('dev-filtered channel captures only the dev', () => {
  const r = new Router(config);
  assert.equal(r.route(msg('dev-1', 'dev-user')).capture, true);
  const d = r.route(msg('dev-1', 'someone'));
  assert.equal(d.capture, false);
  assert.equal(d.isDev, false);
});

test('threads inherit routing from the parent channel', () => {
  const r = new Router(config);
  assert.equal(r.resolveChannelId({ id: 'thread-9', parentId: 'direct-1', isThread: () => true }), 'direct-1');
  assert.equal(r.route(msg('thread-9', 'someone', { parentId: 'direct-1' })).capture, true);
  // regular channel: parentId is the CATEGORY, must not be used for routing
  assert.equal(r.resolveChannelId({ id: 'direct-1', parentId: 'category-1', isThread: () => false }), 'direct-1');
});

test('resolveTargetPage: roadmap channel diverts to references/roadmap.md', () => {
  assert.equal(
    resolveTargetPage('de/index.md', { channelKind: 'roadmap', statusHint: 'roadmap', text: 'x' }),
    'de/references/roadmap.md',
  );
  assert.equal(
    resolveTargetPage('en/faq.md', { channelKind: 'roadmap', statusHint: 'roadmap', text: 'x' }),
    'en/references/roadmap.md',
  );
});

test('resolveTargetPage: roadmap hint on a live page diverts too', () => {
  assert.equal(
    resolveTargetPage('de/roadmap.md', { channelKind: 'dev-filtered', statusHint: 'roadmap', text: 'Zielversion 0.24' }),
    'de/references/roadmap.md',
  );
});

test('resolveTargetPage: non-roadmap proposals keep their target', () => {
  assert.equal(
    resolveTargetPage('de/index.md', { channelKind: 'direct', statusHint: null, text: 'Hallo' }),
    'de/index.md',
  );
});

test('resolveTargetPage: language falls back to text heuristic', () => {
  assert.equal(
    resolveTargetPage('roadmap.md', { channelKind: 'roadmap', statusHint: 'roadmap', text: 'Wir planen das noch nicht' }),
    'de/references/roadmap.md',
  );
  assert.equal(
    resolveTargetPage('roadmap.md', { channelKind: 'roadmap', statusHint: 'roadmap', text: 'We plan this later' }),
    'en/references/roadmap.md',
  );
});
