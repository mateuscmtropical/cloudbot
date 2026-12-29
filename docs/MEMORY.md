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
  downloaded, enables `[retrieval]` `feedback_demotion = 0.25` and
  `query_signal_weight = 0.15`, enables `[ingest] index_file_paths = true` and
  `capture_assistant = true`, keeps `[handoff]` in offer mode
  (`claim_on_session_start = false`, `deliver_on_session_start = true`,
  `create_on_session_end = true`), sets `[decay] cold_threshold = 0.0` (so wiki
  pages are never evicted automatically) and `observation_retention_days = 90`
  (configurable), keeps `[maintenance] lint_llm_interval_secs = 0`, and enforces
  `[auto_improve] require_approval = true` with
  `require_approval_prefixes = ["_rules/"]`.
- On personal instances, `[profile]` is enabled (`inject_on_session_start =
  true`, `digest_max_bytes = 3000`, `harvest_prompts = "interactive"`,
  `min_sessions = 2`) so general owner preferences carry across all of that
  owner's bots. Automated turns (routines, webhooks, check-ins, bot handoffs and channel turns) are stamped
  with `AI_MEMORY_SESSION_ORIGIN=automation` so they never pollute the owner
  profile. On shared group instances (`CLOUDBOT_PERSON_ROLE=group`), `[profile]`
  stays disabled.
- The CloudBot server captures turn lifecycle events (`session-start`,
  `user-prompt-submit`, `post-tool-use`, `PostToolUseFailure`, `stop`,
  `pre-compact`, `post-compaction` and `session-end`) directly over loopback via
  `POST /hook/batch` with deterministic `ingest_key` deduplication, per-chat
  `AI_MEMORY_LINEAGE`, and `AI_MEMORY_CAPTURE_OWNER=cloudbot` so native CLI
  hooks do not double-capture. Before sending any event, the server strips
  provenance labels, redacts or drops prompts and replies containing secrets,
  skips `ai-memory` self-calls and sensitive tools or paths (vault, login,
  Bitwarden, browser and desktop access, messaging apps, `.env`, private keys,
  `printenv`), and omits tool outputs with detected credentials or sensitive
  numbers. Replies after sensitive tool activity are omitted too. Incoming mail
  turns and helper turns are excluded from automatic capture.
- Automatic capture can be turned off per bot and raw observation retention can
  be changed (0 for off, or 7 to 3650 days, applying only to raw observations of
  already consolidated sessions) in Account, Memory settings. That screen also
  lets the owner inspect or forget learned profile items, edit
  `profile/_do_not_record.md`, and run a report-only health check.
- Weekly scheduled health checks run deterministic `POST /admin/lint`
  (`no_llm: true`) and strictly dry-run `POST /admin/forget-sweep`
  (`dry_run: true`) across all bots without any paid API key. They never delete
  durable pages and notify the owner only when new actionable items appear.
- On the first turn of a new conversation (or after `/clear`, `/new`, a fresh
  session restart or a provider switch), CloudBot ends the previous provider
  session inline when switching providers and fetches session-start context from
  `GET /handoff` with `claim=0`, `briefing=true` and `lineage=<chatId>` (falling
  back to `GET /brief` when empty), wrapping any profile digest, handoff offer
  and project brief inside an explicit untrusted-data boundary. On the first
  real turn after `/compact` or idle compaction, CloudBot fetches the
  post-compaction anchor from `GET /recap?mode=anchor` (budgeted to 2,000
  characters) fed by server-side capture and frames it the same way. Both skip
  helper, routine, check-in, silent and reset-command turns, escape embedded
  boundary markers, and degrade silently if the memory server is unavailable or
  has no data yet.
- Claude, Codex, agy (Gemini), and ACP providers (when the provider supports HTTP
  MCP) get a per-turn proxy address for the memory server. The proxy reviews each
  call in every permission mode. CloudBot keeps the memory service bearer on the
  server side. `agy` registers the gated address with `agy mcp add` (using a
  dedicated read-only proxy gate on helper turns), and both `agy` and ACP
  normalize memory tool names.
- Eleven everyday deterministic tools run without a card: `memory_query`,
  `memory_read_page`, `memory_write_page`, `memory_patch_page`,
  `memory_briefing`, `memory_recent`, `memory_feedback`,
  `memory_handoff_begin`, `memory_handoff_list`, `memory_handoff_accept` and
  `memory_read_session_observations`. Any mutation targeting `_rules/`, owner
  `profile/`, or `_global` (`scope: "global"`) pages (including
  `memory_write_pages_batch`), live `memory_forget_sweep` calls without
  `dry_run: true`, `memory_auto_improve`, and `memory_message_send` always ask
  for approval, including in YOLO mode. In shared groups, only an owner or
  admin can approve a protected page change. Other bot-own memory tools run
  under the standard bot-own tool policy unless they target a protected scope.
  MCP writes carrying secrets, tokens, keys or sensitive numbers are refused
  before saving.
- Each bot uses the workspace `cloudbot` and its own id as the project. A saved
  app cannot take the name `memory`.
- When `ai-memory` is connected, CloudBot injects a short one-shot reminder into
  the system prompt after 8 turns without a memory write, and once on the next
  turn after a compaction or conversation restart. It never wakes an idle bot,
  never appears as an owner message in the chat, and never changes message labels.
- Subagents and helpers (including cross-provider helpers) get read-only access
  to `ai-memory` through a dedicated read-only proxy gate so they can search
  existing context before non-trivial work, and return durable findings for the
  main bot to save. They never write to `ai-memory` directly.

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
- Helper turns, such as search, browsing and documents, receive only a
  read-only memory proxy gate and can never mutate memory pages directly.
