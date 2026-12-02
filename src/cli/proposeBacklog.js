import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config/env.js';
import { openDb } from '../storage/db.js';
import { Repository } from '../storage/repository.js';
import { Router, detectStatusHint, resolveTargetPage, needsMirror } from '../discord/router.js';
import { Batcher } from '../discord/batcher.js';
import { DocsIndex } from '../wiki/docsIndex.js';
import { OllamaClient } from '../llm/ollamaClient.js';
import { SequentialQueue } from '../llm/queue.js';
import { generateProposal } from '../llm/proposalGenerator.js';
import { exportProposalJson } from '../storage/exporter.js';

/**
 * Propose wiki updates for ingested raw_messages that no proposal covers yet
 * (e.g. messages that only arrived via backfill). Idempotent: batch_key is
 * checked against existing proposals, and batch_key has a UNIQUE index.
 *
 * Usage: npm run propose-backlog -- [--limit N] [--channel <channelId>] [--since <ISO date>] [--dry-run]
 */
export function parseArgs(argv) {
  const args = { limit: 200, channel: null, since: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--limit') args.limit = Number(argv[++i]);
    else if (argv[i] === '--channel') args.channel = argv[++i];
    else if (argv[i] === '--since') args.since = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (args.since && Number.isNaN(Date.parse(args.since))) {
    throw new Error(`Invalid --since date: ${args.since} (expected e.g. 2026-12-01)`);
  }
  return args;
}

const normHeading = (s) => s.toLowerCase().replace(/[^a-z0-9äöüß]+/gi, '');

async function main() {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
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

  if (!(await ollama.ping())) {
    throw new Error(`Ollama not reachable at ${config.OLLAMA_BASE_URL} — start it first`);
  }

  // messages already referenced by any proposal (source ids + batch first id)
  const covered = new Set();
  for (const r of db.prepare('SELECT batch_key, source_message_ids FROM wiki_proposals').all()) {
    if (r.batch_key?.includes(':')) covered.add(r.batch_key.slice(r.batch_key.indexOf(':') + 1));
    try {
      for (const id of JSON.parse(r.source_message_ids)) if (/^\d+$/.test(id)) covered.add(id);
    } catch { /* malformed legacy rows (e.g. timestamps) — skip */ }
  }

  let rows = db
    .prepare('SELECT * FROM raw_messages ORDER BY created_at')
    .all()
    .filter((r) => !r.is_bot && !covered.has(r.id));
  if (args.channel) rows = rows.filter((r) => r.channel_id === args.channel);
  if (args.since) {
    const ts = Date.parse(args.since);
    rows = rows.filter((r) => r.created_at >= ts);
  }
  // same capture rules as the live listener
  rows = rows.filter((r) => {
    const kind = router.classifyChannel(r.channel_id, Boolean(r.is_dev));
    return kind === 'roadmap' || kind === 'direct' || kind === 'dev-filtered';
  });
  rows = rows.slice(0, args.limit);
  console.log(`[propose-backlog] ${rows.length} unproposed message(s) to batch`);

  const msgs = rows.map((r) => ({
    id: r.id,
    channelId: r.channel_id,
    threadId: r.thread_id,
    authorId: r.author_id,
    authorUsername: r.author_username,
    content: r.content,
    createdAt: r.created_at,
  }));

  const batches = batcher.batch(msgs);
  if (args.dryRun) {
    for (const batch of batches) {
      console.log(
        `[dry-run] batch ${batch[0].channelId}:${batch[0].id} (${batch.length} msg) first: ` +
          JSON.stringify(batch[0].content.slice(0, 80)),
      );
    }
    console.log(`[propose-backlog] dry-run: ${batches.length} batch(es), no proposals created`);
    db.close();
    process.exit(0);
  }
  let enqueued = 0;
  let skipped = 0;
  for (const batch of batches) {
    const batchKey = `${batch[0].channelId}:${batch[0].id}`;
    if (repo.hasProposal(batchKey)) { skipped++; continue; }
    enqueued++;
    queue.enqueue(async () => {
      try {
        const text = batch.map((m) => m.content).join('\n');
        const sourceChannelId = batch[0].channelId;
        const firstMessageId = String(batch[0].id);
        const sourceIsDev = batch.some((m) => m.authorId === config.GAME_DEV_USER_ID);
        const channelKind = router.classifyChannel(sourceChannelId, sourceIsDev);
        // same context enrichment as the live listener: preceding captured
        // messages for dev-filtered batches (offline equivalent of fetchContext)
        const contextMessages =
          channelKind === 'dev-filtered'
            ? repo.contextBefore({
                channelId: sourceChannelId,
                threadId: batch[0].threadId,
                beforeCreatedAt: batch[0].createdAt,
                limit: config.CONTEXT_MESSAGES_BEFORE,
              })
            : [];
        const wikiMatches = docsIndex.match(text, 5);
        const { wikiMatches: fitted } = batcher.fitBudget(batch, wikiMatches);
        const proposal = await generateProposal(ollama, {
          batch,
          contextMessages,
          wikiMatches: fitted,
          knownPaths: docsIndex.listPaths(),
        });
        const statusHint = detectStatusHint(text, channelKind);
        // roadmap/planning content is diverted to references/roadmap.md, never live pages
        const divertedPage = resolveTargetPage(proposal.target_page, { channelKind, statusHint, text });
        if (divertedPage !== proposal.target_page) {
          proposal.target_page = divertedPage;
          proposal.target_section = null;
          proposal.aligned = docsIndex.listPaths().includes(divertedPage);
        }
        let sectionMismatch = false;
        if (proposal.target_section) {
          const page = docsIndex.pages.find((p) => p.relPath === proposal.target_page);
          if (page) {
            sectionMismatch = !page.headings.some((h) => normHeading(h) === normHeading(proposal.target_section));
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
        // same JSON artifact export as the live listener (when enabled)
        let exportedPath = null;
        if (config.EXPORT_PROPOSAL_FILES) {
          exportedPath = exportProposalJson(config.PROPOSALS_DIR, {
            ...proposal,
            batchKey,
            isRelevant: proposal.is_relevant,
            model: config.OLLAMA_MODEL,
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
            `(relevant=${proposal.is_relevant}, conf=${proposal.confidence.toFixed(2)}, kind=${channelKind}${statusHint ? '/' + statusHint : ''})` +
            `${proposal.confidential_hits?.length ? ', REDACTED:' + proposal.confidential_hits.join(',') : ''}` +
            `${proposal.content_overlap >= 0.6 ? `, overlap=${proposal.content_overlap.toFixed(2)}` : ''}` +
            (exportedPath ? ' -> ' + exportedPath : ''),
        );
      } catch (err) {
        console.error(`[proposal error] batch ${batchKey}: ${err.message}`);
      }
    });
  }
  await queue.drain();
  console.log(`[propose-backlog] done: ${enqueued} batch(es) proposed, ${skipped} already had proposals`);
  db.close();
  process.exit(0);
}

// only run when executed directly, so tests can import parseArgs
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error('Propose-backlog error:', err.message);
    process.exit(1);
  });
}
