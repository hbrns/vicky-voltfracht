import { SnowflakeUtil } from 'discord.js';

const BATCH_SIZE = 100;
const RATE_LIMIT_SLEEP_MS = 1_000;

/**
 * Convert a YYYY-MM-DD start date into a Discord Snowflake so forward
 * pagination can resume from that point in time.
 */
export function snowflakeFromDate(dateStr) {
  const timestamp = new Date(`${dateStr}T00:00:00.000Z`).getTime();
  if (Number.isNaN(timestamp)) {
    throw new Error(`Invalid date: ${dateStr} (expected YYYY-MM-DD)`);
  }
  return SnowflakeUtil.generate({ timestamp });
}

/**
 * Rate-limit-aware forward pagination through a channel's history.
 * Paginates with `after` in batches of 100, starting at the checkpoint
 * cursor (or the snowflake derived from --since) and stops when a page
 * returns fewer than BATCH_SIZE messages.
 *
 * @param {import('discord.js').TextBasedChannel} channel
 * @param {string|null} startAfter snowflake cursor to resume after
 * @param {(msg) => void} onMessage called for each fetched message (oldest first)
 * @returns {Promise<string|null>} the newest message id seen (new checkpoint)
 */
export async function fetchHistory(channel, startAfter, onMessage) {
  let after = startAfter;
  let newest = startAfter;
  for (;;) {
    const page = await channel.messages.fetch({ limit: BATCH_SIZE, after });
    if (page.size === 0) break;
    const sorted = [...page.values()].sort((a, b) => {
      const diff = BigInt(a.id) - BigInt(b.id);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
      return a.createdTimestamp - b.createdTimestamp;
    });
    for (const msg of sorted) {
      onMessage(msg);
      if (!newest || BigInt(msg.id) > BigInt(newest)) newest = msg.id;
    }
    if (page.size < BATCH_SIZE) break;
    after = sorted[sorted.length - 1].id;
    await sleep(RATE_LIMIT_SLEEP_MS);
  }
  return newest;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
