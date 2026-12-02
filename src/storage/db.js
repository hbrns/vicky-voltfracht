import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

// The interactive PATH `node` can be a bundled binary whose libstdc++ lacks
// GLIBCXX_3.4.29; better-sqlite3 then fails at require time. Fail with a clear
// hint instead of a raw ERR_DLOPEN_FAILED (see the vicky-bot skill).
const require = createRequire(import.meta.url);
let Database;
try {
  Database = require('better-sqlite3');
} catch (err) {
  if (err?.code === 'ERR_DLOPEN_FAILED' || /GLIBCXX|CXXABI/.test(err?.message ?? '')) {
    throw new Error(
      'better-sqlite3 failed to load: wrong node binary or LD_LIBRARY_PATH. ' +
        'Use a current Node.js (e.g. via nvm) and unset LD_LIBRARY_PATH. Cause: ' + err.message,
    );
  }
  throw err;
}

/**
 * Open (and create if needed) the SQLite database in WAL mode.
 * @param {string} sqlitePath
 */
export function openDb(sqlitePath) {
  const abs = path.resolve(sqlitePath);
  mkdirSync(path.dirname(abs), { recursive: true });
  const db = new Database(abs);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS raw_messages (
      id TEXT PRIMARY KEY,               -- Discord message snowflake
      channel_id TEXT NOT NULL,
      thread_id TEXT,                    -- parent thread/forum id if applicable
      guild_id TEXT,
      author_id TEXT NOT NULL,
      author_username TEXT,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,       -- epoch ms
      edited_at INTEGER,                 -- epoch ms of last edit
      is_bot INTEGER NOT NULL DEFAULT 0,
      is_dev INTEGER NOT NULL DEFAULT 0, -- authored by GAME_DEV_USER_ID
      context_json TEXT,                 -- attached preceding/thread context
      ingested_via TEXT NOT NULL DEFAULT 'live', -- live | backfill
      created_ts TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_raw_messages_channel ON raw_messages(channel_id, created_at);

    CREATE TABLE IF NOT EXISTS backfill_checkpoints (
      channel_id TEXT PRIMARY KEY,
      last_message_id TEXT NOT NULL,     -- snowflake cursor (exclusive "after")
      updated_ts TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wiki_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_key TEXT NOT NULL,           -- channel_id + first message id
      target_page TEXT NOT NULL,
      target_section TEXT,
      change_type TEXT NOT NULL CHECK (change_type IN ('add','update','clarify','conflict')),
      confidence REAL NOT NULL,
      is_relevant INTEGER NOT NULL DEFAULT 1,
      summary TEXT NOT NULL,
      markdown_content TEXT NOT NULL,
      source_message_ids TEXT NOT NULL,  -- JSON array of snowflakes
      model TEXT,
      exported_path TEXT,                -- proposals/*.md once exported
      aligned INTEGER NOT NULL DEFAULT 1, -- 1 = target_page is an existing wiki page
      closest_pages TEXT,                -- JSON array of {path,title,score} nearest existing pages
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','applied','rejected')),
      reviewed_at TEXT,                  -- when status left 'open'
      reviewer_note TEXT,                -- free-text note from the reviewer
      created_ts TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_wiki_proposals_batch ON wiki_proposals(batch_key);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wiki_proposals_batch_unique ON wiki_proposals(batch_key);
  `);
  // existing databases: add columns if missing
  for (const col of [
    'ALTER TABLE wiki_proposals ADD COLUMN aligned INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE wiki_proposals ADD COLUMN closest_pages TEXT',
    "ALTER TABLE wiki_proposals ADD COLUMN status TEXT NOT NULL DEFAULT 'open'",
    'ALTER TABLE wiki_proposals ADD COLUMN reviewed_at TEXT',
    'ALTER TABLE wiki_proposals ADD COLUMN reviewer_note TEXT',
    // provenance / routing metadata (added 2026-12-02): make the source channel
    // queryable instead of buried in batch_key, and flag roadmap content so it
    // can be routed to references/roadmap.md instead of live pages.
    'ALTER TABLE wiki_proposals ADD COLUMN source_channel_id TEXT',
    'ALTER TABLE wiki_proposals ADD COLUMN channel_kind TEXT', // direct | dev-filtered | roadmap
    'ALTER TABLE wiki_proposals ADD COLUMN status_hint TEXT', // e.g. 'roadmap'
    'ALTER TABLE wiki_proposals ADD COLUMN source_is_dev INTEGER',
    'ALTER TABLE wiki_proposals ADD COLUMN first_message_id TEXT',
    'ALTER TABLE wiki_proposals ADD COLUMN context_message_ids TEXT',
    'ALTER TABLE wiki_proposals ADD COLUMN duplicate_of INTEGER',
    'ALTER TABLE wiki_proposals ADD COLUMN section_mismatch INTEGER',
    // confidentiality + review ergonomics: terms redacted from proposal text,
    // de/en mirror flag, and content-overlap score vs the closest page excerpt
    'ALTER TABLE wiki_proposals ADD COLUMN confidential_hits TEXT',
    'ALTER TABLE wiki_proposals ADD COLUMN needs_mirror INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE wiki_proposals ADD COLUMN content_overlap REAL',
  ]) {
    try {
      db.exec(col);
    } catch {
      /* column already exists */
    }
  }
}
