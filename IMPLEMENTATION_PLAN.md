# IMPLEMENTATION_PLAN — vicky_voltfracht

Goal: a Discord bot that turns Voltfracht community messages into **review-only**
wiki update proposals, matched against the read-only published wiki at
`/home/user/sources/voltfracht-wiki/docs`, with all inference done by a local
Ollama model on an RTX 2070 (8 GB VRAM).

## Phase 1 — Environment, storage, ingestion

- Rocky Linux host with NVIDIA driver verified via `nvidia-smi`; Ollama served
  at `http://127.0.0.1:11434` (`ollama pull qwen3:8b`, alternatives
  `llama3.1:8b` / `mistral:7b`).
- SQLite schema (`raw_messages`, `backfill_checkpoints`, `wiki_proposals`) in
  WAL mode via better-sqlite3; idempotent upserts keyed on Discord snowflake.
- Read-only wiki docs index: scan `WIKI_DOCS_DIR` Markdown files, extract
  headings/excerpts/keywords into an in-memory lookup. The bot never writes or
  commits inside the wiki repo.
- Discord ingestion in two modes:
  - Live: `MessageCreate` / `MessageUpdate` on the Gateway.
  - Backfill: `npm run backfill -- --since YYYY-MM-DD [--channel <id>]`,
    converting the date to a snowflake (`SnowflakeUtil.generate`) and paging
    forward in batches of 100; per-channel cursors in `backfill_checkpoints`
    make interrupted runs resume without duplicates.

## Phase 2 — Grouping, context enrichment, token budgeting

- Burst grouping: consecutive same-author messages in the same channel/thread
  within `BATCH_WINDOW_MINUTES` (default 7) form one batch.
- Context enrichment: when `sgio.app` (`GAME_DEV_USER_ID`) posts in a
  `DEV_FILTERED_CHANNELS` channel, attach up to `CONTEXT_MESSAGES_BEFORE`
  (default 3) preceding messages; inside threads also include the thread
  starter. Threads/forum posts resolve `channel.parentId` to inherit parent
  routing rules.
- Token budgeting: batches and matched wiki excerpts are truncated/split to
  stay within ~2,500 tokens / 10,000 characters per prompt, keeping the total
  inside `OLLAMA_NUM_CTX=4096`.

## Phase 3 — Sequential LLM extraction, dedup, noise filtering

- Single-concurrency FIFO queue (`src/llm/queue.js`): exactly one `/api/chat`
  request at a time to avoid GPU contention and VRAM OOM on the RTX 2070.
- Every request sends `num_ctx: 4096` and `think: false`, plus a strict JSON
  Schema through Ollama's native `format` parameter; responses are validated
  with zod before persistence.
- The prompt injects only the top matching existing page excerpts (from the
  read-only index), so the model can set `is_relevant: false` for banter or
  already-documented facts, and choose `change_type` of `add | update |
  clarify | conflict` with a `confidence` score.

## Phase 4 — Review workflow and deployment

- Proposals are persisted to SQLite and exported as Zensical Markdown files in
  `proposals/` using `!!! info "Source Context"`, `!!! tip "Proposed Wiki
  Entry"`, `!!! warning "Review Notes"` admonitions with 4-space indented
  bodies. Nothing is auto-published.
- Humans review proposals (with `source_message_ids` for traceability) and
  apply approved edits manually to `/home/user/sources/voltfracht-wiki/docs`
  in that repo's own workflow.
- Deployment via `deploy/vicky-voltfracht.service` (Rocky Linux systemd unit,
  `After=network-online.target ollama.service`), with graceful
  `SIGINT`/`SIGTERM` shutdown that drains the LLM queue.

## Safeguards

- **Discord rate limits:** backfill pages in batches of 100 with sleeps
  between pages; live ingestion relies on the Gateway and never bulk-fetches.
- **Edit re-evaluation:** `MessageUpdate` re-runs routing + proposal
  generation so edited facts don't go stale.
- **Read-only wiki isolation:** the bot only reads `WIKI_DOCS_DIR`; all writes
  land in its own SQLite DB and `proposals/` directory.
- **VRAM/OOM protection (RTX 2070, 8 GB):** `qwen3:8b` Q4_K_M (~5.2 GB),
  `num_ctx: 4096`, `think: false`, strict single-request queue, prompt budget
  of ~10,000 chars, and a request timeout with abort.
