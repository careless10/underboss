---
name: agent-bridge
description: List and message other agent sessions running on this computer - both other Claude Code sessions and OpenAI Codex threads. Use when the user asks what sessions/agents are running, asks to check on or message another session by name, or asks to bridge/relay something between a Claude session and a Codex session.
---

# Agent Bridge

Installed by Underboss's Codex add-on. Claude Code sessions and Codex threads don't know about each other; this is the bridge.

## Claude Code sessions: the built-in tools

- `ListAgents` lists the live Claude Code sessions on this computer.
- `SendMessage({to: "<name>", message: "..."})` delivers into a live session. To answer a message that came in, copy its `from` as your `to`.

## Codex threads: `bin/codex-list.sh` and `bin/codex-send.sh`

- `bin/codex-list.sh [name-filter]`: Codex threads on this computer (from `~/.codex/state_5.sqlite`), each with its id, name, folder, last activity, `tokens_used`, and `[OPEN NOW]` when it is open in a Codex client.
- `bin/codex-send.sh <name-or-id> "message" [--write] [--yes]`: sends to one thread. It refuses a name that fits more than one thread.
  - **Open in a Codex client** (the ChatGPT app or `codex`): goes through `codex queue`. The thread gets it at its next turn, and its answer stays in Codex.
  - **Not open:** goes through `codex exec resume`, which wakes the thread and prints its answer. It **replays the thread's whole history**, so the cost grows with `tokens_used`, not with your message: say so and get a yes first.
  - `--write` lets a woken thread change files and run commands (it is read-only otherwise). Only when the user asks for exactly that.

## Windows, or no `sqlite3`

The two scripts need bash and `sqlite3`, which Windows doesn't have. There:

- `node bin/list-codex-threads.js`: the 20 most recent threads (Node's own SQLite), each marked `OPEN NOW` or `dormant`.
- Open thread: `codex queue --thread <id> --message "..."`.
- Dormant thread: `codex exec --sandbox read-only resume --skip-git-repo-check <id> "..."` (same cost warning as above).
- `codex` may not be on the PATH: look in `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`, or install `npm install -g @openai/codex` (it shares the app's sign-in).

Both directions are messages, not a live conversation: nothing waits for a reply. Needs Codex signed in (`codex login`).
