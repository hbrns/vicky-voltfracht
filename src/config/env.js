import { config as loadEnv } from 'dotenv';
import { z } from 'zod';

loadEnv();

const envSchema = z.object({
  DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN is required'),
  GUILD_ID: z.string().min(1, 'GUILD_ID is required'),
  DIRECT_WIKI_CHANNEL_IDS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean)),
  DEV_FILTERED_CHANNEL_IDS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean)),
  // Channels whose content is roadmap/planning, not shipped facts. They are
  // captured like direct wiki channels but flagged channel_kind='roadmap' so
  // reviewers route them to references/roadmap.md instead of live pages.
  // Default = the known 🗺️-entwicklungsplan channel; override via env.
  ROADMAP_CHANNEL_IDS: z
    .string()
    .default('1554442576076079176')
    .transform((s) => s.split(',').map((v) => v.trim()).filter(Boolean)),
  GAME_DEV_USER_ID: z.string().min(1, 'GAME_DEV_USER_ID is required'),
  GAME_DEV_USERNAME: z.string().default('sgio.app'),
  CONTEXT_MESSAGES_BEFORE: z.coerce.number().int().min(0).max(50).default(3),
  BATCH_WINDOW_MINUTES: z.coerce.number().int().min(1).max(120).default(7),
  BACKFILL_START_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'BACKFILL_START_DATE must be YYYY-MM-DD')
    .default('2026-01-01'),
  WIKI_DOCS_DIR: z.string().default('../voltfracht-wiki/docs'),
  OLLAMA_BASE_URL: z.string().url().default('http://127.0.0.1:11434'),
  OLLAMA_MODEL: z.string().default('qwen3:8b'),
  OLLAMA_NUM_CTX: z.coerce.number().int().min(512).max(32768).default(4096),
  SQLITE_PATH: z.string().default('./data/vicky.db'),
  PROPOSALS_DIR: z.string().default('./proposals'),
  // JSON proposal artifacts are optional (off by default); the SQLite DB is
  // the source of truth for review state.
  EXPORT_PROPOSAL_FILES: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
});

let cached = null;

/**
 * Validate and return the environment configuration.
 * Throws a descriptive error listing every invalid/missing variable.
 */
export function loadConfig() {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}
