import { loadConfig } from '../config/env.js';
import { createDiscordClient } from '../discord/client.js';
import { Router } from '../discord/router.js';
import { snowflakeFromDate, fetchHistory } from '../discord/backfillFetcher.js';
import { openDb } from '../storage/db.js';
import { Repository } from '../storage/repository.js';

/**
 * Historical backfill CLI.
 * Usage: npm run backfill -- --since YYYY-MM-DD [--channel <channelId>]
 * Falls back to BACKFILL_START_DATE when --since is omitted. Per-channel
 * cursors are stored in SQLite so interrupted runs resume without duplicates.
 */
function parseArgs(argv) {
  const args = { since: null, channel: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--since') args.since = argv[++i];
    else if (argv[i] === '--channel') args.channel = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: npm run backfill -- --since YYYY-MM-DD [--channel <channelId>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

async function main() {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  const since = args.since ?? config.BACKFILL_START_DATE;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    throw new Error(`--since must be YYYY-MM-DD, got "${since}"`);
  }

  const db = openDb(config.SQLITE_PATH);
  const repo = new Repository(db);
  const router = new Router(config);

  const client = createDiscordClient();
  await client.login(config.DISCORD_TOKEN);
  await new Promise((resolve) => client.once('clientReady', resolve));
  console.log(`[backfill] logged in as ${client.user.tag}, since=${since}`);

  const guild = await client.guilds.fetch(config.GUILD_ID);
  const wanted = new Set([
    ...config.DIRECT_WIKI_CHANNEL_IDS,
    ...config.DEV_FILTERED_CHANNEL_IDS,
  ]);
  const channels = await guild.channels.fetch();
  const targets = [...channels.values()].filter(
    (ch) => ch && ch.isTextBased?.() && !ch.isThread?.() && (args.channel ? ch.id === args.channel : wanted.has(ch.id)),
  );

  if (targets.length === 0) {
    console.log('[backfill] no matching channels found.');
  }

  for (const channel of targets) {
    const startAfter = repo.getCheckpoint(channel.id) ?? snowflakeFromDate(since).toString();
    console.log(`[backfill] channel ${channel.id} (${channel.name}) resuming after ${startAfter}`);
    let count = 0;
    const newest = await fetchHistory(channel, startAfter, (msg) => {
      const decision = router.route(msg);
      if (!decision.capture) return;
      repo.saveMessage({
        id: msg.id,
        channelId: msg.channelId,
        threadId: msg.channel?.parentId ?? null,
        guildId: msg.guildId,
        authorId: msg.author?.id ?? 'unknown',
        authorUsername: msg.author?.username ?? null,
        content: msg.content ?? '',
        createdAt: msg.createdTimestamp,
        editedAt: msg.editedTimestamp ?? null,
        isBot: Boolean(msg.author?.bot),
        isDev: decision.isDev,
        ingestedVia: 'backfill',
      });
      count += 1;
    });
    if (newest) repo.setCheckpoint(channel.id, newest);
    console.log(`[backfill] channel ${channel.id}: stored ${count} messages, cursor=${newest ?? startAfter}`);
  }

  await client.destroy();
  db.close();
  console.log('[backfill] done.');
  process.exit(0);
}

main().catch((err) => {
  console.error('Backfill error:', err);
  process.exit(1);
});
