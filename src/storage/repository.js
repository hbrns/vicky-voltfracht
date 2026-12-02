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
    this.stmtContextBefore = db.prepare(`
      SELECT id, author_username, content, created_at
      FROM raw_messages
      WHERE channel_id = ? AND COALESCE(thread_id, '') = COALESCE(?, '')
        AND created_at < ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);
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
         summary, markdown_content, source_message_ids, model, exported_path, aligned, closest_pages,
         source_channel_id, channel_kind, status_hint, source_is_dev, first_message_id,
         context_message_ids, duplicate_of, section_mismatch,
         confidential_hits, needs_mirror, content_overlap)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtMarkExported = db.prepare('UPDATE wiki_proposals SET exported_path = ? WHERE id = ?');
    this.stmtHasProposal = db.prepare('SELECT 1 FROM wiki_proposals WHERE batch_key = ? LIMIT 1');
    this.stmtSetStatus = db.prepare(
      "UPDATE wiki_proposals SET status = ?, reviewed_at = datetime('now'), reviewer_note = ? WHERE id = ?",
    );
    // note-only update: never touches status or reviewed_at
    this.stmtAnnotate = db.prepare('UPDATE wiki_proposals SET reviewer_note = ? WHERE id = ?');
    // OLDEST open proposal for the same page+section (root of the duplicate
    // chain, NULL-safe via IS) so duplicate_of never chains
    this.stmtFindOpenDuplicate = db.prepare(
      "SELECT id FROM wiki_proposals WHERE status = 'open' AND target_page = ? AND target_section IS ? ORDER BY id ASC LIMIT 1",
    );
    this.stmtRetarget = db.prepare(
      'UPDATE wiki_proposals SET target_page = ?, target_section = NULL, aligned = ? WHERE id = ?',
    );
    this.stmtListProposals = db.prepare(
      'SELECT id, batch_key, target_page, target_section, change_type, confidence, is_relevant, aligned, status, reviewed_at, reviewer_note, exported_path, created_ts, source_channel_id, channel_kind, status_hint, source_is_dev, first_message_id, duplicate_of, section_mismatch, confidential_hits, needs_mirror, content_overlap FROM wiki_proposals ORDER BY id DESC',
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

  /**
   * Up to `limit` captured messages preceding a batch in the same channel/thread,
   * oldest first — the offline equivalent of Router.fetchContext() for backfilled
   * batches. Shaped like formatContextMessage() so it drops into buildUserPrompt.
   */
  contextBefore({ channelId, threadId, beforeCreatedAt, limit }) {
    const rows = this.stmtContextBefore.all(channelId, threadId ?? null, beforeCreatedAt, limit);
    return rows.reverse().map((r) => ({
      id: String(r.id),
      author: r.author_username ?? 'unknown',
      content: r.content ?? '',
      createdAt: r.created_at,
    }));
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
      proposal.sourceChannelId ?? null,
      proposal.channelKind ?? null,
      proposal.statusHint ?? null,
      proposal.sourceIsDev ? 1 : 0,
      proposal.firstMessageId ?? null,
      proposal.contextMessageIds ? JSON.stringify(proposal.contextMessageIds) : null,
      proposal.duplicateOf ?? null,
      proposal.sectionMismatch ? 1 : 0,
      proposal.confidentialHits ? JSON.stringify(proposal.confidentialHits) : null,
      proposal.needsMirror ? 1 : 0,
      proposal.contentOverlap ?? null,
    );
    return Number(info.lastInsertRowid);
  }

  /**
   * Retarget an open proposal (used for roadmap diversion of pre-fix rows):
   * sets target_page, clears target_section, recomputes aligned.
   */
  retargetProposal(id, targetPage, aligned) {
    const info = this.stmtRetarget.run(targetPage, aligned ? 1 : 0, id);
    return info.changes > 0;
  }

  /** Oldest open proposal targeting the same page+section, or null. */
  findOpenDuplicate(targetPage, targetSection) {
    return this.stmtFindOpenDuplicate.get(targetPage, targetSection ?? null)?.id ?? null;
  }

  /** Update only the reviewer note; status and reviewed_at stay untouched. */
  annotateProposal(id, note) {
    const info = this.stmtAnnotate.run(note, id);
    return info.changes > 0;
  }

  /**
   * Backfill provenance columns (source_channel_id, first_message_id,
   * channel_kind, source_is_dev, status_hint) for rows created before these
   * columns existed. Channel is recovered from batch_key ("channelId:msgId");
   * dev flag and roadmap hint come from the source message in raw_messages.
   * @returns {number} rows updated
   */
  backfillProvenance({ roadmapIds = [], directIds = [], devFilteredIds = [], detectHint }) {
    const rows = this.db
      .prepare(
        `SELECT id, batch_key, summary, markdown_content, source_channel_id, first_message_id, source_is_dev
         FROM wiki_proposals
         WHERE channel_kind IS NULL OR source_is_dev IS NULL OR status_hint IS NULL`,
      )
      .all();
    const msgStmt = this.db.prepare('SELECT content, is_dev FROM raw_messages WHERE id = ?');
    const upd = this.db.prepare(
      'UPDATE wiki_proposals SET source_channel_id = ?, first_message_id = ?, channel_kind = ?, source_is_dev = ?, status_hint = ? WHERE id = ?',
    );
    let n = 0;
    for (const r of rows) {
      const sep = r.batch_key.indexOf(':');
      const ch = sep > 0 ? r.batch_key.slice(0, sep) : r.source_channel_id;
      const first = sep > 0 ? r.batch_key.slice(sep + 1) : r.first_message_id;
      const msg = first ? msgStmt.get(first) : null;
      const isDev = msg ? Number(msg.is_dev) : (r.source_is_dev ?? 0);
      let kind = null;
      if (ch && roadmapIds.includes(ch)) kind = 'roadmap';
      else if (ch && directIds.includes(ch)) kind = 'direct';
      else if (ch && devFilteredIds.includes(ch)) kind = 'dev-filtered';
      const text = [msg?.content, r.summary, r.markdown_content].filter(Boolean).join('\n');
      const hint = detectHint ? detectHint(text, kind) : kind === 'roadmap' ? 'roadmap' : null;
      upd.run(ch, first, kind, isDev, hint, r.id);
      n++;
    }
    return n;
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
