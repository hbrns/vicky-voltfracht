import { loadConfig } from '../config/env.js';
import { openDb } from '../storage/db.js';
import { Repository } from '../storage/repository.js';
import { pruneProposals } from '../storage/exporter.js';
import { detectStatusHint, resolveTargetPage } from '../discord/router.js';
import { DocsIndex } from '../wiki/docsIndex.js';

/**
 * Review CLI for wiki proposals. The SQLite row is the source of truth;
 * the exported .json files are the human-readable artifacts.
 *
 * Usage:
 *   npm run review -- list [--status open|applied|rejected] [--page <path>] [--channel <id>] [--roadmap]
 *   npm run review -- apply <id> [--note "..."]
 *   npm run review -- reject <id> [--note "..."]
 *   npm run review -- reopen <id>
 *   npm run review -- annotate <id> --note "..."   # note only; status/reviewed_at untouched
 *   npm run review -- backfill-meta               # fill provenance columns on pre-migration rows
 *   npm run review -- prune [--max-files 1000]
 */
function parseArgs(argv) {
  const args = { cmd: argv[0], status: null, id: null, note: null, maxFiles: 1000, page: null, channel: null, roadmap: false, irrelevant: false };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--status') args.status = argv[++i];
    else if (argv[i] === '--note') args.note = argv[++i];
    else if (argv[i] === '--page') args.page = argv[++i];
    else if (argv[i] === '--channel') args.channel = argv[++i];
    else if (argv[i] === '--roadmap') args.roadmap = true;
    else if (argv[i] === '--irrelevant') args.irrelevant = true;
    else if (argv[i] === '--max-files') args.maxFiles = Number(argv[++i]);
    else if (!args.id && /^\d+$/.test(argv[i])) args.id = Number(argv[i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

function printRows(rows) {
  for (const r of rows) {
    const tags = [r.channel_kind, r.status_hint].filter(Boolean).join('/');
    console.log(
      `#${r.id} [${r.status}] ${r.change_type} -> ${r.target_page} ` +
        `(conf=${Number(r.confidence).toFixed(2)}, rel=${r.is_relevant ? 1 : 0}, aligned=${r.aligned ? 1 : 0}` +
        `${tags ? ', ' + tags : ''}${r.source_is_dev ? ', dev' : ''}${r.duplicate_of ? ', dup-of=#' + r.duplicate_of : ''}` +
        `${r.section_mismatch ? ', section-mismatch' : ''}` +
        `${r.needs_mirror ? ', mirror' : ''}` +
        `${r.confidential_hits ? ', REDACTED' : ''}` +
        `${r.content_overlap >= 0.6 ? ', overlap=' + Number(r.content_overlap).toFixed(2) : ''}) ` +
        `${r.created_ts}${r.reviewed_at ? ' reviewed=' + r.reviewed_at : ''}`,
    );
  }
  console.log(`${rows.length} proposal(s)`);
}

async function main() {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  if (!args.cmd) {
    console.log('Usage: review list [--status S] [--page P] [--channel C] [--roadmap] | apply <id> [--note N] | reject <id> [--note N] | reject-many [--status S] [--page P] [--channel C] [--roadmap] [--irrelevant] --note N | reopen <id> | annotate <id> --note N | backfill-meta | retarget-roadmap | prune [--max-files N]');
    process.exit(0);
  }
  const db = openDb(config.SQLITE_PATH);
  const repo = new Repository(db);

  switch (args.cmd) {
    case 'list': {
      let rows = repo.listProposals(args.status ?? undefined);
      if (args.page) rows = rows.filter((r) => r.target_page === args.page);
      if (args.channel) rows = rows.filter((r) => r.source_channel_id === args.channel);
      if (args.roadmap) rows = rows.filter((r) => r.channel_kind === 'roadmap' || r.status_hint === 'roadmap');
      printRows(rows);
      break;
    }
    case 'annotate': {
      if (!args.id) throw new Error('annotate requires a numeric proposal id');
      if (!args.note) throw new Error('annotate requires --note "..."');
      const changed = repo.annotateProposal(args.id, args.note);
      console.log(changed ? `#${args.id} note updated (status/reviewed_at untouched)` : `#${args.id} not found`);
      break;
    }
    case 'backfill-meta': {
      const n = repo.backfillProvenance({
        roadmapIds: config.ROADMAP_CHANNEL_IDS,
        directIds: config.DIRECT_WIKI_CHANNEL_IDS,
        devFilteredIds: config.DEV_FILTERED_CHANNEL_IDS,
        detectHint: detectStatusHint,
      });
      console.log(`backfilled provenance metadata on ${n} proposal(s)`);
      break;
    }
    case 'reject-many': {
      if (!args.note) throw new Error('reject-many requires --note "..."');
      let rows = repo.listProposals(args.status ?? 'open');
      if (args.page) rows = rows.filter((r) => r.target_page === args.page);
      if (args.channel) rows = rows.filter((r) => r.source_channel_id === args.channel);
      if (args.roadmap) rows = rows.filter((r) => r.channel_kind === 'roadmap' || r.status_hint === 'roadmap');
      if (args.irrelevant) rows = rows.filter((r) => !r.is_relevant);
      let n = 0;
      for (const r of rows) if (repo.setProposalStatus(r.id, 'rejected', args.note)) n++;
      console.log(`rejected ${n} proposal(s)${args.irrelevant ? ' (is_relevant=0)' : ''}`);
      break;
    }
    case 'retarget-roadmap': {
      // re-apply resolveTargetPage() to OPEN roadmap rows (pre-diversion rows)
      const docsIndex = new DocsIndex(config.WIKI_DOCS_DIR);
      await docsIndex.scan();
      const paths = docsIndex.listPaths();
      const rows = repo
        .listProposals('open')
        .filter((r) => r.channel_kind === 'roadmap' || r.status_hint === 'roadmap');
      let n = 0;
      for (const r of rows) {
        const diverted = resolveTargetPage(r.target_page, {
          channelKind: r.channel_kind,
          statusHint: r.status_hint,
          text: '',
        });
        if (diverted !== r.target_page && repo.retargetProposal(r.id, diverted, paths.includes(diverted))) {
          console.log(`#${r.id} ${r.target_page} -> ${diverted}`);
          n++;
        }
      }
      console.log(`retargeted ${n} open roadmap proposal(s) to references/roadmap.md`);
      break;
    }
    case 'apply':
    case 'reject':
    case 'reopen': {
      if (!args.id) throw new Error(`${args.cmd} requires a numeric proposal id`);
      const status = args.cmd === 'apply' ? 'applied' : args.cmd === 'reject' ? 'rejected' : 'open';
      const changed = repo.setProposalStatus(args.id, status, args.note);
      console.log(changed ? `#${args.id} -> ${status}${args.note ? ' (note: ' + args.note + ')' : ''}` : `#${args.id} not found`);
      break;
    }
    case 'prune': {
      // never prune files whose DB row is still open
      const openPaths = repo.openExportedPaths();
      const removed = pruneProposals(config.PROPOSALS_DIR, {
        maxFiles: args.maxFiles,
        isProtected: (abs) => openPaths.has(abs),
      });
      console.log(`pruned ${removed} reviewed proposal file(s); open proposals protected`);
      break;
    }
    default:
      throw new Error(`Unknown command: ${args.cmd}`);
  }
  db.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('Review error:', err.message);
  process.exit(1);
});
