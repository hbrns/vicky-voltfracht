import { execSync } from 'node:child_process';
import { loadConfig } from './config/env.js';
import { createDiscordClient } from './discord/client.js';
import { Router, detectStatusHint, resolveTargetPage, needsMirror } from './discord/router.js';
import { Batcher } from './discord/batcher.js';
import { DocsIndex } from './wiki/docsIndex.js';
import { OllamaClient } from './llm/ollamaClient.js';
import { SequentialQueue } from './llm/queue.js';
import { generateProposal } from './llm/proposalGenerator.js';
import { openDb } from './storage/db.js';
import { Repository } from './storage/repository.js';
import { exportProposalJson, pruneProposals } from './storage/exporter.js';

/**
 * Live listener: MessageCreate / MessageUpdate on the Discord Gateway.
 * Each captured message is stored, then a single-concurrency sequential
 * queue turns message batches into reviewed-only wiki proposals.
 */
async function main() {
  const config = loadConfig();
  // stamp the running code so journalctl shows which commit the unit runs
  try {
    const rev = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    console.log(`[boot] code rev ${rev}`);
  } catch { /* not a git checkout — ignore */ }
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

  // Prune old reviewed proposal files at startup; open proposals are protected.
  const openPaths = repo.openExportedPaths();
  const pruned = pruneProposals(config.PROPOSALS_DIR, { isProtected: (abs) => openPaths.has(abs) });
  if (pruned > 0) console.log(`[storage] pruned ${pruned} reviewed proposal file(s)`);

  const client = createDiscordClient();

  // Burst grouping: consecutive same-author messages in the same channel/thread
  // within BATCH_WINDOW_MINUTES are buffered and proposed as one batch.
  const pending = new Map(); // key -> { msgs: [], contextJson: string|null }
  const windowMs = config.BATCH_WINDOW_MINUTES * 60_000;

  function enqueueProposal(batch, contextJson) {
    const contextMessages = contextJson ? JSON.parse(contextJson) : [];
    const batchKey = `${batch[0].channelId}:${batch[0].id}`;
    if (repo.hasProposal(batchKey)) return; // idempotent: skip re-proposing a batch
    queue.enqueue(async () => {
      try {
      const text = batch.map((m) => m.content).join('\n');
      const wikiMatches = docsIndex.match(text, 5);
      const { wikiMatches: fitted } = batcher.fitBudget(batch, wikiMatches);
      const proposal = await generateProposal(ollama, {
        batch,
        contextMessages,
        wikiMatches: fitted,
        knownPaths: docsIndex.listPaths(),
      });
      // provenance + routing metadata so post-processing can query/filter
      // without parsing batch_key, and roadmap content can be diverted to
      // references/roadmap.md instead of live pages.
      const sourceChannelId = batch[0].channelId;
      const firstMessageId = String(batch[0].id);
      const sourceIsDev = batch.some((m) => m.authorId === config.GAME_DEV_USER_ID);
      const channelKind = router.classifyChannel(sourceChannelId, sourceIsDev);
      const batchText = batch.map((m) => m.content).join('\n');
      const statusHint = detectStatusHint(batchText, channelKind);
      // roadmap/planning content is diverted to references/roadmap.md, never live pages
      const divertedPage = resolveTargetPage(proposal.target_page, { channelKind, statusHint, text: batchText });
      if (divertedPage !== proposal.target_page) {
        proposal.target_page = divertedPage;
        proposal.target_section = null;
        proposal.aligned = docsIndex.listPaths().includes(divertedPage);
      }
      // flag target_section values that do not exist as headings on the target page
      let sectionMismatch = false;
      if (proposal.target_section) {
        const page = docsIndex.pages.find((p) => p.relPath === proposal.target_page);
        if (page) {
          const norm = (s) => s.toLowerCase().replace(/[^a-z0-9äöüß]+/gi, '');
          sectionMismatch = !page.headings.some((h) => norm(h) === norm(proposal.target_section));
        }
      }
      const duplicateOf = repo.findOpenDuplicate(proposal.target_page, proposal.target_section ?? null);
      const id = repo.saveProposal({
        batchKey,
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
        sourceChannelId,
        channelKind,
        statusHint,
        sourceIsDev,
        firstMessageId,
        contextMessageIds: contextMessages.map((c) => String(c.id)),
        duplicateOf,
        sectionMismatch,
        confidentialHits: proposal.confidential_hits?.length ? proposal.confidential_hits : null,
        needsMirror: needsMirror(proposal.target_page, docsIndex.listPaths()),
        contentOverlap: proposal.content_overlap ?? null,
      });
      let exportedPath = null;
      if (config.EXPORT_PROPOSAL_FILES) {
        exportedPath = exportProposalJson(config.PROPOSALS_DIR, {
          ...proposal,
          targetPage: proposal.target_page,
          targetSection: proposal.target_section,
          changeType: proposal.change_type,
          markdownContent: proposal.markdown_content,
          sourceMessageIds: proposal.source_message_ids,
          batchKey,
          isRelevant: proposal.is_relevant,
          model: config.OLLAMA_MODEL,
          aligned: proposal.aligned,
          closestPages: proposal.closest_pages,
          sourceChannelId,
          channelKind,
          statusHint,
          sourceIsDev,
          firstMessageId,
          contextMessageIds: contextMessages.map((c) => String(c.id)),
          duplicateOf,
          sectionMismatch,
          needsMirror: needsMirror(proposal.target_page, docsIndex.listPaths()),
        });
        repo.markExported(id, exportedPath);
      }
      console.log(
        `[proposal #${id}] ${proposal.change_type} -> ${proposal.target_page} ` +
          `(relevant=${proposal.is_relevant}, conf=${proposal.confidence.toFixed(2)})${exportedPath ? ' -> ' + exportedPath : ''}`,
      );
      } catch (err) {
        console.error(`[proposal error] batch ${batchKey}: ${err.message}`);
      }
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
      // edits replace the buffered message instead of duplicating it
      const existingIdx = entry.msgs.findIndex((m) => m.id === msg.id);
      if (existingIdx >= 0) entry.msgs[existingIdx] = msg;
      else entry.msgs.push(msg);
      if (contextJson) entry.contextJson = contextJson;
      pending.set(key, entry);
    }
  }

  // Sweep expired burst windows so a trailing message isn't stuck until the
  // next message or shutdown.
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of pending) {
      const last = entry.msgs[entry.msgs.length - 1];
      if (last && now - last.createdAt > windowMs) {
        pending.delete(key);
        enqueueProposal(entry.msgs, entry.contextJson);
      }
    }
  }, 30_000);
  sweeper.unref();

  // Re-scan the wiki docs periodically so wiki edits are picked up without restart.
  const rescanner = setInterval(async () => {
    await docsIndex.scan();
    console.log(`[wiki] re-indexed ${docsIndex.pages.length} pages`);
  }, 5 * 60_000);
  rescanner.unref();

  client.once('clientReady', () => {
    console.log(`[discord] logged in as ${client.user.tag}`);
  });
  client.on('messageCreate', (m) => handleMessage(m, 'live'));
  client.on('messageUpdate', (oldM, newM) => {
    // Edits may change facts: re-evaluate the full message.
    if (newM?.author && !newM.author.bot) handleMessage(newM, 'update');
  });

  await client.login(config.DISCORD_TOKEN);

  const shutdown = async (signal) => {
    console.log(`\n[shutdown] received ${signal}, flushing pending batches...`);
    clearInterval(sweeper);
    clearInterval(rescanner);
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
