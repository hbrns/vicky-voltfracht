import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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
    generated: new Date().toISOString(),
  };
  writeFileSync(abs, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return abs;
}
