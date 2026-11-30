/**
 * Idempotent persistence helpers over the SQLite schema in db.js.
 */
export class Repository {
  constructor(db) {
    this.db = db;
    this.upsertMessage = db.prepare(`
      INSERT INTO raw_messages
        (id, channel_id, thread_id, guild_id, author_id, author_username, content,
         created_at, edited_at, is_bot, is_dev, context_json, ingested_via)
      VALUES (@id, @channel_id, @thread_id, @guild_id, @author_id, @author_username, @content,
              @created_at, @edited_at, @is_bot, @is_dev, @context_json, @ingested_via)
      ON CONFLICT(id) DO UPDATE SET
        content = excluded.content,
        edited_at = excluded.edited_at,
        context_json = COALESCE(excluded.context_json, raw_messages.context_json)
    `);
    this.stmtGetMessage = db.prepare('SELECT * FROM raw_messages WHERE id = ?');
    this.stmtGetCheckpoint = db.prepare('SELECT last_message_id FROM backfill_checkpoints WHERE channel_id = ?');
    this.stmtSetCheckpoint = db.prepare(`
      INSERT INTO backfill_checkpoints (channel_id, last_message_id, updated_ts)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(channel_id) DO UPDATE SET
        last_message_id = excluded.last_message_id,
        updated_ts = excluded.updated_ts
    `);
    this.insertProposal = db.prepare(`
      INSERT INTO wiki_proposals
        (batch_key, target_page, target_section, change_type, confidence, is_relevant,
         summary, markdown_content, source_message_ids, model, exported_path, aligned, closest_pages)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtMarkExported = db.prepare('UPDATE wiki_proposals SET exported_path = ? WHERE id = ?');
    this.stmtHasProposal = db.prepare('SELECT 1 FROM wiki_proposals WHERE batch_key = ? LIMIT 1');
    this.stmtSetStatus = db.prepare(
      "UPDATE wiki_proposals SET status = ?, reviewed_at = datetime('now'), reviewer_note = ? WHERE id = ?",
    );
    this.stmtListProposals = db.prepare(
      'SELECT id, batch_key, target_page, change_type, confidence, is_relevant, aligned, status, reviewed_at, exported_path, created_ts FROM wiki_proposals ORDER BY id DESC',
    );
    this.stmtOpenPaths = db.prepare(
      "SELECT exported_path FROM wiki_proposals WHERE status = 'open' AND exported_path IS NOT NULL",
    );
    this.stmtListAllProposals = db.prepare('SELECT * FROM wiki_proposals ORDER BY id DESC');
  }

  saveMessage(msg) {
    this.upsertMessage.run({
      id: msg.id,
      channel_id: msg.channelId,
      thread_id: msg.threadId ?? null,
      guild_id: msg.guildId ?? null,
      author_id: msg.authorId,
      author_username: msg.authorUsername ?? null,
      content: msg.content ?? '',
      created_at: msg.createdAt,
      edited_at: msg.editedAt ?? null,
      is_bot: msg.isBot ? 1 : 0,
      is_dev: msg.isDev ? 1 : 0,
      context_json: msg.contextJson ?? null,
      ingested_via: msg.ingestedVia ?? 'live',
    });
  }

  getCheckpoint(channelId) {
    return this.stmtGetCheckpoint.get(channelId)?.last_message_id ?? null;
  }

  setCheckpoint(channelId, lastMessageId) {
    this.stmtSetCheckpoint.run(channelId, lastMessageId);
  }

  hasProposal(batchKey) {
    return Boolean(this.stmtHasProposal.get(batchKey));
  }

  saveProposal(proposal) {
    const info = this.insertProposal.run(
      proposal.batchKey,
      proposal.targetPage,
      proposal.targetSection ?? null,
      proposal.changeType,
      proposal.confidence,
      proposal.isRelevant ? 1 : 0,
      proposal.summary,
      proposal.markdownContent,
      JSON.stringify(proposal.sourceMessageIds),
      proposal.model ?? null,
      proposal.exportedPath ?? null,
      proposal.aligned === false ? 0 : 1,
      proposal.closestPages ? JSON.stringify(proposal.closestPages) : null,
    );
    return Number(info.lastInsertRowid);
  }

  markExported(id, exportedPath) {
    this.stmtMarkExported.run(exportedPath, id);
  }

  setProposalStatus(id, status, note = null) {
    if (!['open', 'applied', 'rejected'].includes(status)) {
      throw new Error(`invalid status "${status}" (open|applied|rejected)`);
    }
    const info = this.stmtSetStatus.run(status, note, id);
    return info.changes > 0;
  }

  listProposals(status = null) {
    const rows = this.stmtListProposals.all();
    return status ? rows.filter((r) => r.status === status) : rows;
  }

  openExportedPaths() {
    return new Set(this.stmtOpenPaths.all().map((r) => r.exported_path));
  }
}
