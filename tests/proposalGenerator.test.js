import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSourceMessageIds, buildUserPrompt } from '../src/llm/proposalGenerator.js';

const batch = [
  { id: '1577315295092015169', createdAt: Date.parse('2026-12-01T13:27:51.451Z'), authorUsername: 'sgio.app', content: 'roadmap' },
  { id: '1577315295092015999', createdAt: Date.parse('2026-12-01T13:28:10.000Z'), authorUsername: 'sgio.app', content: 'more' },
];

test('keeps model IDs that are batch snowflakes', () => {
  assert.deepEqual(sanitizeSourceMessageIds(batch, ['1577315295092015999']), ['1577315295092015999']);
});

test('drops non-snowflake values (regression: proposal #369 stored a timestamp)', () => {
  assert.deepEqual(
    sanitizeSourceMessageIds(batch, ['2026-12-01T13:27:51.451Z']),
    ['1577315295092015169', '1577315295092015999'],
  );
});

test('mixed garbage + one valid id keeps only the valid one', () => {
  assert.deepEqual(
    sanitizeSourceMessageIds(batch, ['nonsense', '1577315295092015169']),
    ['1577315295092015169'],
  );
});

test('user prompt leads with id= so the model copies snowflakes, not timestamps', () => {
  const prompt = buildUserPrompt(batch, []);
  assert.match(prompt, /\[id=1577315295092015169 ts=2026-12-01T13:27:51\.451Z\]/);
  assert.doesNotMatch(prompt, /\[2026-12-01T13:27:51\.451Z\] sgio\.app \(/);
});
