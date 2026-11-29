import { loadConfig } from './config/env.js';
import { createDiscordClient } from './discord/client.js';
import { Router } from './discord/router.js';
import { Batcher } from './discord/batcher.js';
import { DocsIndex } from './wiki/docsIndex.js';
import { OllamaClient } from './llm/ollamaClient.js';
import { SequentialQueue } from './llm/queue.js';
import { generateProposal } from './llm/proposalGenerator.js';
import { openDb } from './storage/db.js';
import { Repository } from './storage/repository.js';
import { exportProposalJson } from './storage/exporter.js';

/**
 * Live listener: MessageCreate / MessageUpdate on the Discord Gateway.
 * Each captured message is stored, then a single-concurrency sequential
 * queue turns message batches into reviewed-only wiki proposals.
 */
async function main() {
  const config = loadConfig();
  const db = openDb(config.SQLITE_PATH);
  const repo = new Repository(db);
  const router = new Router(config);
  const batcher = new Batcher(config.BATCH_WINDOW_MINUTES);
  const queue = new SequentialQueue();
  const ollama = new OllamaClient({
    baseUrl: config.OLLAMA_BASE_URL,
    model: config.OLLAMA_MODEL,
    numCtx: config.OLLAMA_NUM_CTX,
  });

  const docsIndex = new DocsIndex(config.WIKI_DOCS_DIR);
  await docsIndex.scan();
  console.log(`[wiki] indexed ${docsIndex.pages.length} pages from ${config.WIKI_DOCS_DIR}`);

  const client = createDiscordClient();

  // Burst grouping: consecutive same-author messages in the same channel/thread
  // within BATCH_WINDOW_MINUTES are buffered and proposed as one batch.
  const pending = new Map(); // key -> { msgs: [], contextJson: string|null }
  const windowMs = config.BATCH_WINDOW_MINUTES * 60_000;

  function enqueueProposal(batch, contextJson) {
    const contextMessages = contextJson ? JSON.parse(contextJson) : [];
    queue.enqueue(async () => {
      const text = batch.map((m) => m.content).join('\n');
      const wikiMatches = docsIndex.match(text, 5);
      const { wikiMatches: fitted } = batcher.fitBudget(batch, wikiMatches);
      const proposal = await generateProposal(ollama, {
        batch,
        contextMessages,
        wikiMatches: fitted,
        knownPaths: docsIndex.listPaths(),
      });
      const id = repo.saveProposal({
        batchKey: `${batch[0].channelId}:${batch[0].id}`,
        targetPage: proposal.target_page,
        targetSection: proposal.target_section,
        changeType: proposal.change_type,
        confidence: proposal.confidence,
        isRelevant: proposal.is_relevant,
        summary: proposal.summary,
        markdownContent: proposal.markdown_content,
        sourceMessageIds: proposal.source_message_ids,
        model: config.OLLAMA_MODEL,
        aligned: proposal.aligned,
        closestPages: proposal.closest_pages,
      });
      const exportedPath = exportProposalJson(config.PROPOSALS_DIR, {
        ...proposal,
        targetPage: proposal.target_page,
        targetSection: proposal.target_section,
        changeType: proposal.change_type,
        markdownContent: proposal.markdown_content,
        sourceMessageIds: proposal.source_message_ids,
        batchKey: `${batch[0].channelId}:${batch[0].id}`,
        isRelevant: proposal.is_relevant,
        model: config.OLLAMA_MODEL,
        aligned: proposal.aligned,
        closestPages: proposal.closest_pages,
      });
      repo.markExported(id, exportedPath);
      console.log(
        `[proposal #${id}] ${proposal.change_type} -> ${proposal.target_page} ` +
          `(relevant=${proposal.is_relevant}, conf=${proposal.confidence.toFixed(2)}) -> ${exportedPath}`,
      );
    });
  }

  async function handleMessage(message, via) {
    const decision = router.route(message);
    if (!decision.capture) return;

    let contextJson = null;
    if (decision.isDev && decision.reason === 'dev-in-filtered-channel') {
      const context = await router.fetchContext(message);
      contextJson = JSON.stringify(context);
    }

    repo.saveMessage({
      id: message.id,
      channelId: message.channelId,
      threadId: message.channel?.parentId ?? null,
      guildId: message.guildId,
      authorId: message.author.id,
      authorUsername: message.author.username,
      content: message.content ?? '',
      createdAt: message.createdTimestamp,
      editedAt: message.editedTimestamp ?? null,
      isBot: Boolean(message.author.bot),
      isDev: decision.isDev,
      contextJson,
      ingestedVia: via,
    });

    const msg = {
      id: message.id,
      channelId: message.channelId,
      threadId: message.channel?.parentId ?? null,
      authorId: message.author.id,
      authorUsername: message.author.username,
      content: message.content ?? '',
      createdAt: message.createdTimestamp,
    };
    const key = `${msg.channelId}:${msg.threadId}:${msg.authorId}`;
    const entry = pending.get(key) ?? { msgs: [], contextJson: null };
    const last = entry.msgs[entry.msgs.length - 1];
    if (last && msg.createdAt - last.createdAt > windowMs) {
      // burst window expired: propose the buffered batch, start a new one
      pending.delete(key);
      enqueueProposal(entry.msgs, entry.contextJson);
      pending.set(key, { msgs: [msg], contextJson });
    } else {
      entry.msgs.push(msg);
      if (contextJson) entry.contextJson = contextJson;
      pending.set(key, entry);
    }
  }

  client.once('clientReady', () => {
    console.log(`[discord] logged in as ${client.user.tag}`);
  });
  client.on('messageCreate', (m) => handleMessage(m, 'live'));
  client.on('messageUpdate', (oldM, newM) => {
    // Edits may change facts: re-evaluate the full message.
    if (newM?.author && !newM.author.bot) handleMessage(newM, 'live');
  });

  await client.login(config.DISCORD_TOKEN);

  const shutdown = async (signal) => {
    console.log(`\n[shutdown] received ${signal}, flushing pending batches...`);
    for (const entry of pending.values()) enqueueProposal(entry.msgs, entry.contextJson);
    pending.clear();
    await queue.drain().catch(() => {});
    await client.destroy();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
