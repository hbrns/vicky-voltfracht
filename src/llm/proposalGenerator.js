import { z } from 'zod';
import { sanitizeProposal } from './confidentialTerms.js';

/**
 * Word 5-gram Jaccard similarity between two texts — used to flag proposals
 * whose markdown_content largely duplicates the closest existing page excerpt.
 */
export function contentOverlap(a, b) {
  const grams = (s) => {
    const words = String(s ?? '').toLowerCase().split(/[^a-z0-9äöüß]+/i).filter(Boolean);
    const g = new Set();
    for (let i = 0; i + 5 <= words.length; i++) g.add(words.slice(i, i + 5).join(' '));
    return g;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Zod schema mirroring the strict JSON Schema passed to Ollama's `format`
 * parameter. Every proposal must validate against this before persistence.
 */
export const proposalSchema = z.object({
  is_relevant: z
    .boolean()
    .describe('False for casual dev banter or facts already documented in the wiki.'),
  target_page: z
    .string()
    .regex(/\.md$/i, 'target_page must end in .md')
    .describe('Existing relative path under docs/ or a proposed new .md path.'),
  target_section: z
    .string()
    .nullable()
    .describe('Existing heading on the target page, or null for a new page/section.'),
  change_type: z
    .enum(['add', 'update', 'clarify', 'conflict'])
    .describe('add=new content, update=changes existing facts, clarify=ambiguity, conflict=contradicts wiki.'),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe('Model confidence in the proposal, 0.0-1.0.'),
  summary: z.string().describe('One-paragraph human-readable summary for reviewers.'),
  markdown_content: z
    .string()
    .describe('The proposed Markdown wiki content (Zensical-compatible).'),
  source_message_ids: z
    .array(z.string())
    .min(1)
    .describe('Discord snowflake IDs of the source messages.'),
  aligned: z
    .boolean()
    .optional()
    .describe('True if target_page is an existing wiki page; false if it is a proposed new path.'),
  closest_pages: z
    .array(
      z.object({
        path: z.string(),
        title: z.string(),
        score: z.number(),
      }),
    )
    .optional()
    .describe('Existing wiki pages most relevant to this batch (computed locally, not by the model).'),
});

/** JSON Schema handed to Ollama's native structured-output `format` param. */
export const proposalJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'is_relevant',
    'target_page',
    'target_section',
    'change_type',
    'confidence',
    'summary',
    'markdown_content',
    'source_message_ids',
  ],
  properties: {
    is_relevant: { type: 'boolean' },
    target_page: { type: 'string', pattern: '\\.md$' },
    target_section: { type: ['string', 'null'] },
    change_type: { type: 'string', enum: ['add', 'update', 'clarify', 'conflict'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    summary: { type: 'string' },
    markdown_content: { type: 'string' },
    source_message_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
    aligned: { type: 'boolean' },
    closest_pages: {
      type: 'array',
      items: { type: 'object', properties: { path: { type: 'string' }, title: { type: 'string' }, score: { type: 'number' } }, required: ['path', 'title', 'score'] },
    },
  },
};

export function buildSystemPrompt({ wikiMatches, knownPaths }) {
  const contextBlock = wikiMatches.length
    ? wikiMatches
        .map(
          (m) =>
            `### ${m.relPath} (score ${m.score.toFixed(1)})\nHeadings: ${m.headings.join(' | ') || '(none)'}\n${m.excerpt}`,
        )
        .join('\n\n')
    : '(no closely matching existing pages — a new page may be appropriate)';

  return `You are vicky_voltfracht, a wiki-curation assistant for the Voltfracht game community.
You receive Discord message batches from the game developer and must decide whether they
contain facts worth documenting in the community wiki, and if so, propose a wiki edit.

RULES:
- The wiki docs are READ-ONLY reference. Never claim to have edited them; you only propose.
- Set is_relevant=false for casual banter, jokes, or facts already covered by the excerpts below.
- Prefer target_page = EXACTLY one of the existing page paths listed below (copy it verbatim).
  Only if no existing page fits may you propose a NEW path, and it MUST start with "en/" or
  "de/", use lowercase hyphenated file names, and end in ".md" (e.g. "de/mechanics/new-topic.md").
  Never invent paths outside en/ or de/, never use spaces or underscores in file names.
  Proposals whose target_page is not an existing page are still accepted, but flagged as
  unaligned (aligned=false) so reviewers can decide where the new page belongs.
- Match the target_page language to the message language: German content -> "de/...",
  English content -> "en/...". Prefer the same language tree as the closest existing page.
- change_type "conflict" means the message contradicts what the wiki currently documents.
- Keep markdown_content concise, factual and in the wiki's existing style.
- Always include the Discord message IDs you used in source_message_ids — copy the
  id= snowflake values from the batch verbatim (never the timestamp).

EXISTING WIKI PAGES (paths):
${knownPaths.join('\n')}

TOP MATCHING EXISTING PAGE EXCERPTS:
${contextBlock}`;
}

export function buildUserPrompt(batch, contextMessages = []) {
  const lines = batch.map(
    (m) => `[id=${m.id} ts=${new Date(m.createdAt).toISOString()}] ${m.authorUsername}: ${m.content}`,
  );
  const contextBlock = contextMessages.length
    ? `\n\nCONVERSATION CONTEXT (preceding messages):\n${contextMessages
        .map((c) => `[id=${c.id} ts=${new Date(c.createdAt).toISOString()}] ${c.author}: ${c.content}`)
        .join('\n')}`
    : '';
  return `Classify this message batch and, if relevant, propose a wiki update as strict JSON.

MESSAGE BATCH:
${lines.join('\n')}${contextBlock}`;
}

/**
 * Run one batch through the LLM and validate the response with zod.
 * Retries once with the validation error fed back if the model's JSON
 * violates the schema (e.g. target_page missing the .md suffix).
 * @returns {Promise<z.infer<typeof proposalSchema>>}
 */
export async function generateProposal(ollama, { batch, contextMessages, wikiMatches, knownPaths }) {
  const system = buildSystemPrompt({ wikiMatches, knownPaths });
  let user = buildUserPrompt(batch, contextMessages);
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const raw = await ollama.chatJson({ system, user, format: proposalJsonSchema });
      const json = JSON.parse(extractJson(raw));
      // Coerce common model mistakes BEFORE zod validation so a missing .md
      // suffix doesn't fail the whole proposal.
      if (typeof json.target_page === 'string') {
        json.target_page = normalizeTargetPage(json.target_page);
        if (!json.target_page.endsWith('.md')) json.target_page += '.md';
      }
      const parsed = proposalSchema.parse(json);
      // Guard against degenerate paths like "de/.md" (empty basename): for
      // relevant proposals this triggers the retry; for irrelevant ones a
      // placeholder is fine since target_page is not acted upon.
      if (/^(en|de)?\/?\.md$/.test(parsed.target_page)) {
        if (parsed.is_relevant) {
          throw new Error('target_page has an empty file name; propose a real page path');
        }
        parsed.target_page = 'de/index.md';
      }
      parsed.target_page = normalizeTargetPage(parsed.target_page);
      // Enforce ground truth for provenance: source_message_ids must be snowflake
      // IDs from this batch. The model occasionally emits the timestamp instead
      // of the id (happened on proposal #369), which broke later message lookups.
      parsed.source_message_ids = sanitizeSourceMessageIds(batch, parsed.source_message_ids);
      // Propose anyway even if the path is not an existing page — flag it as
      // unaligned and make sure the proposed path follows the repo convention.
      parsed.aligned = knownPaths.includes(parsed.target_page);
      if (!parsed.aligned && !/^(en|de)\//.test(parsed.target_page)) {
        parsed.target_page = `de/${parsed.target_page}`;
      }
      if (!parsed.target_page.endsWith('.md')) parsed.target_page += '.md';
      // attach the locally computed closest existing pages so reviewers can
      // decide "merge into existing page" vs. "create the proposed new page"
      parsed.closest_pages = wikiMatches.map((m) => ({ path: m.relPath, title: m.title, score: m.score }));
      // redact anything that must never reach the public wiki, and record hits
      parsed.confidential_hits = sanitizeProposal(parsed);
      // flag likely duplicates of the closest existing page (reviewers decide)
      parsed.content_overlap = contentOverlap(parsed.markdown_content, wikiMatches[0]?.excerpt ?? '');
      return parsed;
    } catch (err) {
      lastError = err;
      user += `\n\nYour previous response failed validation: ${err.message}. ` +
        'Return strict JSON that exactly matches the required schema. target_page must be an ' +
        'existing page path from the list (verbatim) or a new "en/..." / "de/..." .md path.';
    }
  }
  throw lastError;
}

/** Normalize common model mistakes: leading docs/, spaces/underscores, case. */
function normalizeTargetPage(p) {
  return p.trim().replace(/^docs\//i, '').replace(/[\s_]+/g, '-').toLowerCase();
}

/**
 * Keep only IDs that are real snowflakes of this batch; if the model returned
 * none of them (e.g. only timestamps), fall back to the full batch so the row
 * always has valid provenance.
 */
export function sanitizeSourceMessageIds(batch, ids) {
  const batchIds = new Set(batch.map((m) => String(m.id)));
  const valid = (Array.isArray(ids) ? ids : []).map(String).filter((id) => batchIds.has(id));
  return valid.length ? valid : [...batchIds];
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('LLM response did not contain a JSON object');
  }
  return text.slice(start, end + 1);
}
