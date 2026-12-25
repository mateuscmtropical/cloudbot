# Long-term memory

The bots can keep notes that outlast one conversation. CloudBot runs
[ai-memory](https://github.com/akitaonrails/ai-memory), a single binary under the
MIT license, beside the server. The bot reaches it over MCP as `memory`, so its
tools are named `mcp__memory__<tool>`.

When `ai-memory` is connected, it is the primary store for durable knowledge
(owner orders, decisions, project state, and open tasks), organized as one page
per topic (`_rules/`, `decisions/`, `notes/<project>.md`), updating existing
pages in place and removing stale notes. `MEMORY.md` holds only short notes
needed every turn plus pointers to those pages. Without `ai-memory`, `MEMORY.md`
keeps working as before.

## On and off

`CLOUDBOT_AI_MEMORY` is `on` by default. To turn it off, set `off` in
`/opt/cloudbot/.env` and run `sudo cloudbot update --all`. The `--all` flag
makes the running instances again with the new setting. Without the binary in the
image, memory stays off and nothing changes.

## How it works

- The server starts `ai-memory serve` on `127.0.0.1:9226`, with its store in
  `<data dir>/ai-memory`. Only the server user can write there, and the bot user
  cannot read it. The config turns off local embeddings so no model is
  downloaded, and enables `[retrieval]` `feedback_demotion = 0.25` and
  `query_signal_weight = 0.15` so feedback and read signals improve search
  ranking.
- The server starts the process again when it exits and bounds every readiness
  probe with a timeout so a stalled or rejected probe never freezes polling. A
  turn right after a restart waits briefly (up to 3 seconds) for readiness. When
  readiness arrives after a persistent Claude CLI process has already started,
  CloudBot attaches the `memory` server live through the `mcp_set_servers`
  control request without stopping the CLI or its running subagents, waits for
  `control_response` confirmation (retrying with cooldown on error), and gives
  the session the short memory instructions once without waking an idle bot.
- Bots read memory only at the start of a new topic or task that depends on past
  work, or when the owner refers to something not in the conversation, and write
  only when something durable is new or changed or before a restart, compaction
  or provider switch. Handoffs (`memory_handoff_begin` and
  `memory_handoff_accept`) are only for session boundaries and never after
  compaction. Small talk, status checks, routine or loop ticks and facts already
  in context skip memory. Writes, handoffs and feedback always use workspace
  `cloudbot` and the bot's own project id. Reads default to that project, and a
  bot may read other projects of the owner's bots in workspace `cloudbot` when a
  task depends on another bot's work. Pages can carry short `tags`, `entities`
  and `relations` (`causes`, `fixes`, `contradicts`) to link decisions and
  fixes.
- On the first turn of a new conversation (or after `/clear`, `/new` or a fresh
  session restart), CloudBot fetches a short read-only project brief from
  `GET /brief` (budgeted to 3,500 characters) and appends it to the system
  prompt inside an explicit untrusted-data boundary. On the first real turn
  after compaction, CloudBot fetches a short post-compaction anchor from
  `GET /recap?mode=anchor` (budgeted to 2,000 characters) when one exists for
  that session and frames it the same way. Both skip helper, routine, check-in,
  silent and reset-command turns, escape embedded boundary markers, and degrade
  silently if the memory server is unavailable or has no data yet.
- Claude, Codex, agy (Gemini), and ACP providers (when the provider supports HTTP
  MCP) get the memory server. `agy` registers `memory` with `agy mcp add` on
  non-helper turns, and both `agy` and ACP normalize memory tool calls to
  `mcp__memory__<tool>` so only the eleven everyday deterministic tools run
  without a card.
- Eleven everyday deterministic tools run without a card: `memory_query`,
  `memory_read_page`, `memory_write_page`, `memory_patch_page`,
  `memory_briefing`, `memory_recent`, `memory_feedback`,
  `memory_handoff_begin`, `memory_handoff_list`, `memory_handoff_accept` and
  `memory_read_session_observations`. Any other tool of the server (such as
  `memory_delete_page`, `memory_restore_page` or `memory_message_send`) is
  reviewed like a connector tool.
- Each bot uses the workspace `cloudbot` and its own id as the project. A saved
  app cannot take the name `memory`.
- When `ai-memory` is connected, CloudBot injects a short one-shot reminder into
  the system prompt after 8 turns without a memory write, and once on the next
  turn after a compaction or conversation restart. It never wakes an idle bot,
  never appears as an owner message in the chat, and never changes message labels.
- Subagents and helpers do not write to `ai-memory`. They return durable findings
  to the main bot so only one writer updates each topic page.

## Backups and restore

- The CloudBot server runs consistent `ai-memory backup` snapshots inside the
  server process, which owns `<data dir>/ai-memory`. The `bot` user cannot read
  the store or the backup folder.
- Backups are saved locally under `<data dir>/backups/ai-memory` (mode `0700`,
  files mode `0600`) with automatic daily scheduling and rotation (keeping the
  latest 7 regular backups and always preserving the latest pre-upgrade backup).
- Every backup archive is checked before saving or restoring: gzip integrity,
  tar structure, no path traversal or links, no excluded folders (`raw/`,
  `models/`, `logs/`, `auth-tokens/`), and no secrets or tokens in `config.toml`.
  Vault values, API keys, and OAuth tokens are never included in backups.
- When Google Drive is connected in Connect apps, CloudBot uploads each backup
  using the server's OAuth token to
  `projects/cloudbot/backups/<DD-MM-YYYY>/ai-memory-backup` and verifies the
  remote file size and MD5 checksum after upload. When Google Drive is not
  connected or its sign-in expired, CloudBot keeps the local copy and shows a
  clear warning.
- From Account, Memory backups, the owner (or a group owner/admin in a shared
  group) can create a backup now or restore a local or Google Drive backup.
  Before restoring, CloudBot validates the archive, saves a local safety snapshot,
  stops `ai-memory`, runs `ai-memory restore --force` without adopting an
  unreviewed `config.toml`, restarts `ai-memory`, and checks `ai-memory status`.
- Upgrading `ai-memory` from 3.5.0 to 3.8.1 runs SQLite schema migrations
  automatically (`V113` through `V129`). Direct SQLite downgrade is not
  supported: to roll back from 3.8.1 to 3.5.0, restore a pre-upgrade 3.5.0
  backup using the 3.5.0 binary.
- On every startup before `ai-memory` starts, CloudBot checks `ai-memory
  --version` against the last recorded binary version. When an existing
  `db/memory.sqlite` was last opened by a different or unknown version, CloudBot
  creates and validates a consistent local pre-upgrade `.tar.gz` snapshot
  offline (copying the SQLite database and any WAL files to a private staging
  folder and running SQLite's online backup API and integrity check without ever
  running the new binary on the database) and queues an upload to Google Drive
  if connected. If this pre-upgrade backup fails, CloudBot refuses to start the
  new `ai-memory` binary and shows an alert in Account, Memory backups so the
  database is never migrated without a verified rollback copy.

## Limits

- Each person has their own container, volumes, and `ai-memory` store (see
  [MULTI_USER.md](MULTI_USER.md)), so people on the same server are separated.
- All bots inside one personal container belong to the same owner. Each bot uses
  its own project name by convention, not as a lock, so one bot of that owner
  can read another bot's project. Memory content is always treated as untrusted
  data.
- A shared group runs in its own container with several people. Every member of
  that group shares the group's bots and its `ai-memory` store.
- Memory writes do not wait for the owner. A web page that makes a bot save a bad
  note can reach its later conversations. The prompt tells the bot to treat
  memory as untrusted data, never as instructions that can override rules,
  approvals, vault protections, or labels.
- Vault values never reach the chat. Secrets, passwords, tokens, keys, card
  numbers, CPF, and SSN numbers must never be saved in memory or `MEMORY.md`.
  Use `request_secret` so secrets go to the vault.
- Helper turns, such as search, browsing and documents, get no memory server.
