import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'proposal';
}

function indentAdmonition(lines) {
  return lines.map((l) => (l.length ? `    ${l}` : l)).join('\n');
}

/**
 * Export a proposal as a human-readable Zensical Markdown file using
 * standard admonitions with 4-space indented bodies. Review-only: files are
 * written to PROPOSALS_DIR, never to the live wiki repo.
 *
 * @returns {string} the absolute path of the written file
 */
export function exportProposal(proposalsDir, proposal) {
  mkdirSync(proposalsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${stamp}_${proposal.changeType}_${slugify(proposal.targetPage)}.md`;
  const abs = path.resolve(proposalsDir, filename);

  const sourceIds = proposal.sourceMessageIds.join(', ');
  const reviewNotes = [
    `Confidence: ${proposal.confidence.toFixed(2)}`,
    `Change type: ${proposal.changeType}`,
    proposal.isRelevant
      ? 'Relevance: classified as relevant by the LLM (verify manually).'
      : 'Relevance: classified as NOT relevant (kept for audit only).',
  ];

  const md = `# Wiki Proposal: ${proposal.targetPage}

!!! info "Source Context"
${indentAdmonition([
  `Source message IDs: ${sourceIds}`,
  `Batch: ${proposal.batchKey}`,
  `Generated: ${new Date().toISOString()}`,
  proposal.model ? `Model: ${proposal.model}` : 'Model: unknown',
])}

!!! tip "Proposed Wiki Entry"
${indentAdmonition([
  `Target page: \`${proposal.targetPage}\``,
  proposal.targetSection ? `Target section: ${proposal.targetSection}` : 'Target section: (new page)',
  '',
  '```markdown',
  ...proposal.markdownContent.split('\n'),
  '```',
])}

!!! warning "Review Notes"
${indentAdmonition([
  ...reviewNotes,
  '',
  proposal.summary,
])}
`;

  writeFileSync(abs, md, 'utf8');
  return abs;
}
