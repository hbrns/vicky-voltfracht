# vicky_voltfracht

Discord bot that reads Voltfracht community messages and drafts **wiki update
proposals for manual review** against the published wiki docs. It never writes
to the live wiki — proposals are stored in SQLite and exported as JSON
files under `proposals/`.

## Architecture

```
Discord Gateway ──► router ──► batcher ──► sequential LLM queue ──► Ollama (local)
                        │            │            │
                        ▼            ▼            ▼
                   SQLite      SQLite      wiki docs index (read-only)
                   (raw msgs)  (proposals)        │
                                                  ▼
                                          /home/user/sources/voltfracht-wiki/docs
                                                  │
                                                  ▼
                                          proposals/*.json (human review)
```

## Rocky Linux setup

```bash
# 1. Verify the GPU and NVIDIA driver
nvidia-smi                       # expect RTX 2070, 8 GB VRAM

# 2. Install and start Ollama, pull the default model
sudo systemctl enable --now ollama
ollama pull qwen3:8b             # alternatives: llama3.1:8b, mistral:7b

# 3. Verify read access to the published wiki docs (read-only reference)
ls /home/user/sources/voltfracht-wiki/docs
test -r /home/user/sources/voltfracht-wiki/docs && echo OK

# 4. Configure and install dependencies
cd ~/sources/vicky_voltfracht
cp .env.example .env             # fill in DISCORD_TOKEN, GUILD_ID, channel/user IDs
npm install

# 5. Healthcheck: Ollama reachable, model present, wiki docs readable
npm run healthcheck
```

## Usage

```bash
# Live listener (MessageCreate / MessageUpdate on the Gateway)
npm start

# Watch mode during development
npm run dev

# Historical backfill (resumable via SQLite cursors)
npm run backfill -- --since 2026-01-01
npm run backfill -- --since 2026-01-01 --channel 1234567890123456789
```

## Configuration

See `.env.example` for all variables. Notable ones:

| Variable | Default | Purpose |
|---|---|---|
| `DIRECT_WIKI_CHANNEL_IDS` | — | channels where all non-bot messages are captured |
| `DEV_FILTERED_CHANNEL_IDS` | — | channels where only `sgio.app` is captured |
| `GAME_DEV_USER_ID` / `GAME_DEV_USERNAME` | `sgio.app` | dev author filter |
| `CONTEXT_MESSAGES_BEFORE` | `3` | preceding messages attached for dev posts |
| `BATCH_WINDOW_MINUTES` | `7` | burst grouping window |
| `WIKI_DOCS_DIR` | `/home/user/sources/voltfracht-wiki/docs` | read-only wiki reference |
| `OLLAMA_MODEL` | `qwen3:8b` | local model (Q4_K_M, ~5.2 GB VRAM) |
| `OLLAMA_NUM_CTX` | `4096` | KV cache budget for 8 GB VRAM |
| `SQLITE_PATH` / `PROPOSALS_DIR` | `./data/vicky.db` / `./proposals` | storage |

## systemd deployment

```bash
sudo cp deploy/vicky-voltfracht.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now vicky-voltfracht
journalctl -u vicky-voltfracht -f
```

The unit starts after `network-online.target` and `ollama.service`, and sends
`SIGTERM` on stop so the sequential LLM queue can drain gracefully.

## Review workflow

1. The bot stores each proposal in SQLite (`wiki_proposals`) with all fields
   (`target_page`, `change_type`, `confidence`, `aligned`, `closest_pages`,
   `markdown_content`, `source_message_ids`, `status`, …). The DB is the
   source of truth. Optionally it also writes `proposals/*.json` artifacts
   when `EXPORT_PROPOSAL_FILES=true` (default: off).
2. A human reviews proposals in the DB and tracks status via the CLI:
   ```bash
   npm run review -- list --status open
   npm run review -- apply 42 --note "merged into changelog"
   npm run review -- reject 43 --note "already documented"
   npm run review -- reopen 42
   npm run review -- prune            # removes old files, never open ones
   ```
3. Approved content is applied **manually** to
   `/home/user/sources/voltfracht-wiki/docs` in that repo's own workflow.
