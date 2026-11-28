import { z } from 'zod';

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
- Prefer target_page values from the existing pages list when possible; only propose a new
  .md path when no existing page fits.
- change_type "conflict" means the message contradicts what the wiki currently documents.
- Keep markdown_content concise, factual and in the wiki's existing style.
- Always include the Discord message IDs you used in source_message_ids.

EXISTING WIKI PAGES (paths):
${knownPaths.join('\n')}

TOP MATCHING EXISTING PAGE EXCERPTS:
${contextBlock}`;
}

export function buildUserPrompt(batch, contextMessages = []) {
  const lines = batch.map(
    (m) => `[${new Date(m.createdAt).toISOString()}] ${m.authorUsername} (${m.id}): ${m.content}`,
  );
  const contextBlock = contextMessages.length
    ? `\n\nCONVERSATION CONTEXT (preceding messages):\n${contextMessages
        .map((c) => `[${new Date(c.createdAt).toISOString()}] ${c.author} (${c.id}): ${c.content}`)
        .join('\n')}`
    : '';
  return `Classify this message batch and, if relevant, propose a wiki update as strict JSON.

MESSAGE BATCH:
${lines.join('\n')}${contextBlock}`;
}

/**
 * Run one batch through the LLM and validate the response with zod.
 * @returns {Promise<z.infer<typeof proposalSchema>>}
 */
export async function generateProposal(ollama, { batch, contextMessages, wikiMatches, knownPaths }) {
  const raw = await ollama.chatJson({
    system: buildSystemPrompt({ wikiMatches, knownPaths }),
    user: buildUserPrompt(batch, contextMessages),
    format: proposalJsonSchema,
  });
  const json = JSON.parse(extractJson(raw));
  return proposalSchema.parse(json);
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('LLM response did not contain a JSON object');
  }
  return text.slice(start, end + 1);
}
