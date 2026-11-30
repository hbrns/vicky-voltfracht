import { loadConfig } from '../config/env.js';
import { openDb } from '../storage/db.js';
import { Repository } from '../storage/repository.js';
import { pruneProposals } from '../storage/exporter.js';

/**
 * Review CLI for wiki proposals. The SQLite row is the source of truth;
 * the exported .json files are the human-readable artifacts.
 *
 * Usage:
 *   npm run review -- list [--status open|applied|rejected]
 *   npm run review -- apply <id> [--note "..."]
 *   npm run review -- reject <id> [--note "..."]
 *   npm run review -- reopen <id>
 *   npm run review -- prune [--max-files 1000]
 */
function parseArgs(argv) {
  const args = { cmd: argv[0], status: null, id: null, note: null, maxFiles: 1000 };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--status') args.status = argv[++i];
    else if (argv[i] === '--note') args.note = argv[++i];
    else if (argv[i] === '--max-files') args.maxFiles = Number(argv[++i]);
    else if (!args.id && /^\d+$/.test(argv[i])) args.id = Number(argv[i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

function printRows(rows) {
  for (const r of rows) {
    console.log(
      `#${r.id} [${r.status}] ${r.change_type} -> ${r.target_page} ` +
        `(conf=${Number(r.confidence).toFixed(2)}, rel=${r.is_relevant ? 1 : 0}, aligned=${r.aligned ? 1 : 0}) ` +
        `${r.created_ts}${r.reviewed_at ? ' reviewed=' + r.reviewed_at : ''}`,
    );
  }
  console.log(`${rows.length} proposal(s)`);
}

async function main() {
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  if (!args.cmd) {
    console.log('Usage: review list [--status S] | apply <id> [--note N] | reject <id> [--note N] | reopen <id> | prune [--max-files N]');
    process.exit(0);
  }
  const db = openDb(config.SQLITE_PATH);
  const repo = new Repository(db);

  switch (args.cmd) {
    case 'list':
      printRows(repo.listProposals(args.status ?? undefined));
      break;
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
