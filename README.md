# Context Carbon Copy (`t3x-context-carbon-copy`)

An extension for [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions) that prevents context loss from compaction: after your chosen number of allowed compacts (default **`0` = right before the 1st compact**)—and **strictly only when the thread is completely idle (never mid-task)**—it asks the outgoing thread for an **exhaustive continuity dossier**, replaces it with a **fresh carbon copy** brought 100% up to speed, keeps your **Nested Threads** groups intact (never unnests!), and holds work until you address it.

## Features

- **Adjustable `Compacts allowed before replacing` (Default: `0`):**
  - **`0` (Default):** Resets and replaces right before the very 1st compact.
  - **`1`, `2`, `3`, `5`:** Lets T3 run that many normal compacts first, then triggers the clean Carbon Copy right before the next compact.
- **Strict Idle-Only Guard (Never Interrupts Tasks):**
  - Blocked while a thread is working, running a turn, running subagents, compacting, queued, or waiting for approval/input. Both auto-trigger and manual **Fresh Copy** are disabled while busy and wait for the task to finish + an idle cooldown.
- **Exhaustive 8-Section Continuity Dossier:**
  - Read-from-memory summary prompt (forbidding any tool calls, edits, or commands) capturing identity/role, architecture, chronological log, exact current state, decisions & rejected approaches, user rules/gotchas, pending tasks & next step, and reference index—read untruncated directly from T3's thread state.
- **Seamless Nested Threads Integration (Never Unnests):**
  - Works live with [Nested Threads](https://github.com/vjsworld/t3x-nested-threads) (`v1.4.1+`) to swap the replaced thread's parent/child membership in-place **before** retiring the old thread, preserving exact child order, expand state, and linked-device sync.
- **Per-Chat Toggle (Opt Out Individual Chats):**
  - Toggle Auto Carbon Copy ON/OFF for any individual chat from:
    1. **Right-click** any thread in the sidebar → **Auto Carbon Copy for this chat**
    2. **In-chat banner/chip** → **Disable for chat** / **Mute chat**
    3. **Settings → Extensions → Context Carbon Copy → Per-Chat Controls**
- **Must Be Addressed Before Starting Work (Setting, ON by default):**
  - **ON:** The fresh carbon copy confirms readiness and **must wait** without running tools or starting work until you reply (or click **Go Ahead & Resume** / **Mark Addressed**).
  - **OFF:** The fresh copy can continue pending work right away.

## Install

Requires [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions) (API version 8+).

1. Open **Settings → Extensions → Browse** in T3 Code Extensions.
2. Paste `https://github.com/vjsworld/t3x-context-carbon-copy` into the URL field and click **Install**.
3. If you also use **Nested Threads**, update it to **`v1.4.1+`** so live in-memory group migration works seamlessly without unnesting.

## License

MIT
