import { mkdirSync, readdirSync, unlinkSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Keep at most this many proposal files; oldest are pruned. */
const MAX_PROPOSAL_FILES = 1000;

/**
 * Prune oldest proposal .json files beyond maxFiles, never touching files
 * protected by isProtected (e.g. proposals whose DB row is still 'open').
 * @returns {number} files removed
 */
export function pruneProposals(proposalsDir, { maxFiles = MAX_PROPOSAL_FILES, isProtected = () => false } = {}) {
  const files = readdirSync(proposalsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ abs: path.join(proposalsDir, f), mtime: statSync(path.join(proposalsDir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (const { abs } of files.slice(maxFiles)) {
    if (isProtected(abs)) continue;
    try {
      unlinkSync(abs);
      removed++;
    } catch {
      /* best effort */
    }
  }
  return removed;
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'proposal';
}

/**
 * Export a proposal as a JSON file. Review-only: files are written to
 * PROPOSALS_DIR, never to the live wiki repo.
 *
 * @returns {string} the absolute path of the written file
 */
export function exportProposalJson(proposalsDir, proposal) {
  mkdirSync(proposalsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${stamp}_${proposal.changeType}_${slugify(proposal.targetPage)}.json`;
  const abs = path.resolve(proposalsDir, filename);
  const json = {
    batch_key: proposal.batchKey,
    is_relevant: proposal.isRelevant,
    target_page: proposal.targetPage,
    target_section: proposal.targetSection ?? null,
    change_type: proposal.changeType,
    confidence: proposal.confidence,
    aligned: proposal.aligned !== false,
    closest_pages: proposal.closestPages ?? [],
    summary: proposal.summary,
    markdown_content: proposal.markdownContent,
    source_message_ids: proposal.sourceMessageIds,
    model: proposal.model ?? null,
    source_channel_id: proposal.sourceChannelId ?? null,
    channel_kind: proposal.channelKind ?? null,
    status_hint: proposal.statusHint ?? null,
    source_is_dev: proposal.sourceIsDev ? 1 : 0,
    first_message_id: proposal.firstMessageId ?? null,
    context_message_ids: proposal.contextMessageIds ?? [],
    duplicate_of: proposal.duplicateOf ?? null,
    section_mismatch: proposal.sectionMismatch ? 1 : 0,
    generated: new Date().toISOString(),
  };
  writeFileSync(abs, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return abs;
}
