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
  cannot read it. The config turns off local embeddings, so no model is downloaded.
- The server starts the process again when it exits. A turn gets the memory server
  only after it answers.
- Claude, Codex, agy (Gemini), and ACP providers (when the provider supports HTTP
  MCP) get the memory server. `agy` registers `memory` with `agy mcp add` on
  non-helper turns, and both `agy` and ACP normalize memory tool calls to
  `mcp__memory__<tool>` before review so only the five known tools bypass the
  review model.
- Five tools run without a review card: `memory_query`, `memory_read_page`,
  `memory_write_page`, `memory_handoff_begin` and `memory_handoff_accept`. Any
  other tool of the server goes through the review like a connector tool.
- Each bot uses the workspace `cloudbot` and its own id as the project. A saved
  app cannot take the name `memory`.
- When `ai-memory` is connected, CloudBot injects a short one-shot reminder into
  the system prompt after 8 turns without a memory write, and once on the next
  turn after a compaction or conversation restart. It never wakes an idle bot,
  never appears as an owner message in the chat, and never changes message labels.
- Subagents and helpers do not write to `ai-memory`; they return durable findings
  to the main bot so only one writer updates each topic page.

## Limits

- All bots of one server share one container. The project name is a rule in the
  prompt, not a lock, so a bot could read the project of another bot.
- Memory writes do not wait for the owner. A web page that makes a bot save a bad
  note can reach its later conversations. The prompt tells the bot to treat
  memory as untrusted data, never as instructions that can override rules,
  approvals, reviews, vault protections, or labels.
- Secrets, passwords, tokens, keys, card numbers, CPF, and SSN numbers must never
  be saved in memory or `MEMORY.md`; use `request_secret` so they go to the vault.
- Helper turns, such as search, browsing and documents, get no memory server.
