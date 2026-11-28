# AgentDesk — slice plan (v3: 41 slices for v1, 4 lanes, 3 slices parked)

Source of scope: `AGENTDESK_BUILD_PROMPT.md` (authoritative), plus the decisions below. There are no `specs/`, `docs/adr/` or `CLAUDE.md` files yet, so no ADR conflicts exist. Greenfield repo, linked to `https://github.com/Andruuid/AgentDesk` (branch `main`, which so far holds only a README).

v2 regrouped the earlier 83 slices into 43 so there are fewer review stops, and ordered them into lanes that can run in parallel.

v3 applies the pre-build review (2026-11-28). Slice IDs are unchanged, so the v1 lanes skip from S-38 to S-42:

- **Several windows on one vault** is now a design rule (own section below). It changes S-03, S-15, S-21, S-30 and S-31.
- **New S-00:** both agent SDKs are tried before the provider interface (S-05) and the transcript format (S-19) are fixed.
- **S-39–S-41 (Claude Code over a Copilot proxy) are parked** until after v1.
- **S-24 gains a per-turn `git status` check** that finds agent writes made through a shell. S-36 and S-38 use it.
- **Lanes:** two run at once instead of three; S-15 waits for S-19; S-17 now runs before S-16.

## Decisions taken

- Scope: the whole build prompt, sliced at my discretion.
- `agentdesk.vaultPath` default: `C:\AgentDeskVault` on Windows. **Assumption:** `~/AgentDeskVault` on macOS/Linux.
- Worktrees live under `agentdesk.worktreeRoot`. **Assumption:** default `C:\AgentDeskWorktrees` (Windows) / `~/AgentDeskWorktrees`, layout `<root>/<project-slug>/<item-folder>`.
- The first chat provider is `vscode.lm`. The Copilot SDK comes later behind the same `AgentProvider` interface.
- Chat UI: AgentDesk's **own webview chat panel**, not VS Code's Chat Participant API — the spec needs a custom header (project color, phase), inline Approve/Deny/Always prompts, files-touched chips, and the same panel for Claude Code sessions.
- If a provider SDK doesn't report a file write before it happens, the files-touched diff uses `git HEAD` as its baseline (S-36, also used by S-38).
- Agent writes that bypass file-edit events (a shell `cp`, for example) are found after each turn by comparing `git status` before and after (S-24). They can be flagged, not prevented.
- Context files: the "Add Files…" picker is the guaranteed path (S-13); drag & drop is a separate slice (S-14) and may require Shift-drop.
- Claude Code (Anthropic billing): the extension bundles only the Agent SDK's JS and runs it against a **user-installed `claude` CLI**; hidden when that CLI is missing, too old, or not logged in (S-37).
- **Claude models on a Copilot subscription:**
  - v1 route: a Copilot SDK session (S-35/S-36) with a Claude model chosen in the model picker — GitHub's own agent harness, billed to the Copilot plan. **Assumption:** the Copilot CLI lists Claude models for your plan; S-00 checks it. Plus an escape hatch that opens VS Code's own built-in Claude agent (S-42; no AgentDesk transcript for those).
  - Parked until after v1: running the Claude Code harness itself on the Copilot plan, through a loopback proxy over `vscode.lm` (S-39–S-41, see "Parked until after v1").
  - Data model: every session has `billing: copilot | anthropic` (S-37). A session never switches billing route on resume.
- Transcripts keep **full tool output**, and search indexes it.
- Build fast: per slice only a quick check; performance is a design concern now and measured later.
- Several VS Code windows share one vault at the same time; the rules are in "Several windows, one vault".
- The provider interface and the transcript format are designed from recorded SDK event streams (S-00), not from `vscode.lm` alone.

## Tech stack (agreed)

| Area | Choice |
|---|---|
| Language | TypeScript, strict mode |
| Package manager | npm |
| VS Code engine | latest stable minus 2 — exact version checked in S-01; `engines.vscode` and `@types/vscode` set to match |
| Extension bundle | esbuild → one CommonJS bundle for Node (plus a worker entry from S-31) |
| Webviews | React + Vite, strict CSP (nonce scripts, no `unsafe-eval`, no WebAssembly) |
| Webview UI | Plain React + CSS on `--vscode-*` theme variables; own small components |
| Webview state | React `useReducer`, no state library |
| Runtime validation | `zod` for vault front-matter / `agentdesk.json` and for extension ↔ webview messages |
| Front-matter | `yaml` package + own splitter, so note bodies round-trip byte-for-byte |
| Chat markdown | `markdown-it` with `html: false` + `highlight.js`, colors mapped to theme variables |
| Kanban drag & drop | `@dnd-kit` |
| Search | Hybrid: SQLite FTS5 on disk for full text — Node's built-in `node:sqlite` if the extension host of the minimum VS Code version has it with FTS5 (checked first in S-31), otherwise SQLite compiled to WebAssembly (no native module; must ship FTS5 and file-backed storage). MiniSearch in memory for fuzzy name matching; both in a `worker_threads` worker. Only one window writes the index at a time. `pdfjs-dist` legacy Node build for PDF text, also in the worker |
| Git | `git` CLI spawned from `core/`; built-in `vscode.git` API only for branch-change events |
| File watching | `vscode.workspace.createFileSystemWatcher` (no chokidar) |
| Fuzzy pickers | VS Code QuickPick's built-in matching |
| Dates | `Intl` / `Date`, no date library |
| Providers | `vscode.lm`; `@github/copilot-sdk` (exact version pin); `@anthropic-ai/claude-agent-sdk` against a user-installed `claude` CLI, billed by Anthropic. Parked with S-39–S-41: the loopback proxy (Node `http`) over `vscode.lm`, and `@anthropic-ai/sdk` as a dev dependency for its conformance tests |
| Tests | Vitest for `core/`; Vitest + `happy-dom` + `@testing-library/react` for webviews; `@vscode/test-electron` (Mocha) for smoke tests |
| Lint / format | ESLint flat config + `typescript-eslint`, Prettier (from S-02) |
| CI / packaging | GitHub Actions on windows-latest, ubuntu-latest (xvfb), macos-latest; `@vscode/vsce` |

## Performance: design for it now, measure it later

No performance tests while building. The design must still hold up after **~1 year of heavy use** — 20 projects, 1,500 work items (1,000 archived), 10,000 sessions, ~300 MB of transcripts, 2,000 context files incl. 300 PDFs (~1 GB) — without a rewrite. Every slice follows these rules:

1. **Activation is lazy.** `onView` / `onStartupFinished`, never `*`. The git-guard runs async.
2. **The tree loads level by level.** `getChildren` reads only the node being expanded.
3. **Metadata, not files.** Projects, items and sessions live in an in-memory catalog of front-matter only (session files: first few KB), built in the background and updated from the watcher. Tree, board, Today, switcher and auto-archive read the catalog. Full transcripts are loaded only for open sessions. The catalog interface allows a persistent cache later without touching consumers.
4. **Heavy work runs in a worker thread**: index build/updates, PDF extraction, vault fingerprints.
5. **Search scales on disk** (FTS5), plus a small in-memory name index for fuzzy matching.
6. **Writes are proportional to the change.** Transient status (`running`, `needs-input`) is never written to the vault: it stays in memory and is published to one small status file per live session outside the vault (next section). Session files are written at turn end, done or error. Index updates touch only changed files.
7. **Webviews don't re-render the world.** Streaming deltas batched (≤ every 50 ms); markdown re-renders only the last block; message list and board columns can be virtualized later without a rewrite.

## Several windows, one vault

Several VS Code windows are open at once, one per project or worktree. Each runs its own AgentDesk against the same vault and the same global storage. Every slice follows these rules:

1. **Live status is shared.** Each window publishes the status of its live sessions to `<globalStorage>/runtime/status/<sessionId>.json` (status, workspace folder name, process id, heartbeat every 10 s) and watches that folder. Tree, badge, board and Today show live sessions from all windows. An entry whose heartbeat is older than 30 s is ignored and removed (S-21).
2. **A session is live in one window only.** Opening a session that is live in another window shows it read-only, with a notice naming that window. Notifications come only from the window that owns the session (S-21).
3. **One lock for shared writes.** `<globalStorage>/runtime/vault.lock` (process id and heartbeat; taken over when stale) guards read-modify-write of `agentdesk.json`, folder moves (archive, restore) and the auto-archive job (S-03, S-15). Single-file writes such as `item.md` need no lock: they are atomic and the last write wins.
4. **One index writer.** The window holding `<globalStorage>/runtime/index.lock` updates the search index. The others query it read-only and take over when the lock goes stale. The writer's vault watcher sees changes from every window (S-31).
5. **Switching never kills a running session.** If the current window has a running or needs-input session, the quick switcher opens the target folder in a new window (S-30).

## Slice limits (relaxed in v2)

| Limit | Value / meaning here |
|---|---|
| Outcome | one verifiable outcome per slice; a slice may cover several closely related behaviors of **one subsystem** |
| Size | ≤ 15 files touched, ≤ ~1,500 diff lines |
| Acceptance criteria | 3–7 Given/When/Then |
| Vault format change ("migration") | ≤ 1 per slice: a new file kind, new front-matter fields, a new `agentdesk.json` section, or a new index/snapshot format. Readers always tolerate the older form. |
| Package / crossing | Packages: `extension` (`src/**`) and `webview` (`webview-ui/**`). Crossing: the typed protocol `src/shared/protocol/*`. ≤ 1 crossing per slice. |
| External integration | ≤ 1 new per slice: git CLI, `vscode.lm`, `vscode.git` API, Copilot SDK/CLI, Claude Agent SDK, WASM SQLite, `pdfjs-dist`, `@vscode/test-electron`. |

## Checks: fast per slice, full per merge

- **After every slice (local, < 1 min):** `npm run check` = `tsc --noEmit` (both packages) + lint + `vitest related` for the changed files + esbuild/Vite build.
- **When a lane merges into `main`:** `npm run check:full` (all unit tests) locally, then GitHub Actions runs `npm run ci` = `check:full` + `vsce package` + `@vscode/test-electron` smoke test on Windows, Linux and macOS.
- **Never:** performance benchmarks in `check` or `ci`.
- Where a slice's Verification names tests, those are the ones written in that slice; `npm run check` runs them.

## Execution: lanes and parallelism

**Prerequisite:** done — the local folder is a git repo tracking `origin/main` on GitHub, so CI runs on push. Lanes start from `main` once S-00–S-05 are merged.

**Conflict rules (set up in S-01, kept by every slice):** each feature registers itself through its own module in `src/ui/features/` (no growing `extension.ts`); tree node types live in `src/ui/tree/nodes/`; protocol messages are split per webview (`chat.ts`, `board.ts`, `item.ts`). `package.json` `contributes` edits are append-only and resolved at merge. `src/ui/chat/chatController.ts` stays a thin dispatcher: persistence, status, tools and permissions, files touched, mentions, handoff and each provider's event mapping live in their own modules under `src/ui/chat/` and register with it. Where a slice below lists `chatController.ts`, the change there is a registration line plus the slice's own module.

| Lane | Slices (in order) | Waits for (cross-lane) |
|---|---|---|
| **Foundation** | S-00 ∥ (S-01 → S-02 → S-03), then S-04 ∥ S-05 | S-05: S-00 |
| **A — Vault, tree, board** | S-06 → S-07 → S-08 → S-09 → S-10 → S-11 → S-12 → S-13 → S-14 → S-15 → S-17 → S-16 | S-12: S-19 · S-13: S-20 · S-15: S-19 · S-17: S-21 · S-16: S-34 |
| **B — Chat core** | S-18 → S-19 → S-20 → S-21 → S-22 → S-23 → S-24 → S-25 → S-26 | S-20: S-06 · S-26: S-12 |
| **C — Git workflow, search** | S-27 → S-28 → S-29 → S-30 → S-31 → S-32 → S-33 → S-34 | S-28: S-06 · S-29: S-09 · S-30: S-19, S-21 · S-31: S-19 |
| **D — Providers** | S-35 → S-36 → S-37 → S-38 → S-42 | starts after lane B is finished (S-26) |
| **Finish** | S-43 | all |

- **At most 2 lanes run at once**, because one person reviews and merges everything. Start with A and B. When a lane is blocked on a wait or finished, its session picks up the next unblocked slice of lane C, then of lane D. Each lane runs in its own git worktree and session; I merge lanes into `main` at the "waits for" points.
- **Lanes B and D never run at the same time.** Both change the chat modules, `sessionFile.ts` and `snapshotStore.ts`.
- S-39–S-41 are in no lane (see "Parked until after v1").
- Rough effect: about 24 slice-lengths of wall-clock time instead of 41 serial. That's an estimate from the dependency graph, not a measurement.

---

# Foundation

## S-00: Record the event streams of both agent SDKs (spike)
- **Outcome (1 sentence):** One scripted prompt that reads and edits a file in a scratch repo has been run through `@github/copilot-sdk` and `@anthropic-ai/claude-agent-sdk`, the raw event streams are saved, and `docs/provider-events.md` says how each SDK reports text, tool calls, permissions, file edits, session ids and errors.
- **Why now / depends on:** `providers/types.ts` (S-05) and the transcript format (S-19) are hard to change later, and `vscode.lm` alone is the wrong model for them: with the SDKs, the agent owns the loop, the tools, the history and the file writes. Throwaway code only; nothing ships (S-01's `.vscodeignore` excludes `spikes/`). Depends on nothing and runs alongside S-01–S-03. As a spike it is exempt from the "≤ 1 new integration" limit.
- **Needs from you:** the Copilot CLI and the `claude` CLI installed and logged in on this machine.
- **Files (estimated, with path):** `spikes/package.json`, `spikes/.gitignore` (`out/`, `node_modules/`), `spikes/copilot-sdk-hello.mjs`, `spikes/claude-agent-sdk-hello.mjs`, `docs/provider-events.md`
- **Migration:** no
- **Acceptance criteria:**
  1. Given the Copilot CLI installed and logged in, When `node spikes/copilot-sdk-hello.mjs` runs the prompt in a scratch repo, Then every raw SDK event is written to `spikes/out/copilot.jsonl`.
  2. Given the `claude` CLI installed and logged in, When `node spikes/claude-agent-sdk-hello.mjs` runs the same prompt, Then every raw SDK message is written to `spikes/out/claude.jsonl`.
  3. Given both logs, When the notes are written, Then `docs/provider-events.md` has one table per SDK covering: text deltas, tool call and result, permission request, file edit (reported before or after the write), shell command, session id and resume, abort, error, and the models offered (including whether the Copilot CLI lists Claude models).
  4. Given the notes, When they end, Then they propose one `AgentSession` event union and one set of transcript turn kinds that cover both SDKs and `vscode.lm`, for S-05 and S-19 to adopt.
  5. Given an SDK that can't be installed or authenticated, When its script fails, Then the notes say so and the slice completes with the other one.
- **Verification:** both scripts run once by hand. No `npm run check` — nothing in the product changes.
- **Risk:** low — a preview SDK may need a version pin to run at all.
- **Self-check:** no — 5 files, ~250 lines, 2 integrations (spike exemption).

## S-01: Tree view lists projects read from the vault
- **Outcome (1 sentence):** On activation, the AgentDesk tree view shows one node per `projects/*/project.md` in the configured vault plus an empty Inbox, built on the feature-module structure every later slice follows.
- **Why now / depends on:** Thinnest path through every layer (core reader without `vscode` → tree → wiring → `.vsix` → CI). Read-only on purpose: nothing is written before the git-guard (S-02). Sets the conflict rules for parallel lanes. Depends on nothing.
- **Files (estimated, with path):** `package.json`, `tsconfig.json`, `esbuild.mjs`, `vitest.config.ts`, `.github/workflows/ci.yml`, `.gitignore`, `.vscodeignore`, `README.md` (existing; extended with a setup stub), `src/extension.ts`, `src/ui/features/index.ts`, `src/core/vault/vaultReader.ts`, `src/core/vault/vaultReader.test.ts`, `src/ui/tree/agentDeskTree.ts`, `src/ui/tree/nodes/projectNode.ts`
- **Migration:** yes — vault format v1, read side: `project.md` front-matter (`name`, `icon`, `color`, `repos[]`, `defaultProvider`).
- **Acceptance criteria:**
  1. Given a vault with `projects/shop-backend/project.md` (`name: Shop Backend`), When the extension activates, Then the tree shows "Shop Backend" and "Inbox".
  2. Given a `project.md` with invalid YAML, When activating, Then that project shows its folder name with a warning icon, a warning goes to the "AgentDesk" output channel, and the others load.
  3. Given CRLF line endings, When read, Then the result equals the LF version.
  4. Given the vault path does not exist, When activating, Then the tree shows "No vault at C:\AgentDeskVault" and no folder is created.
  5. Given the manifest, When inspected, Then activation is `onView`/`onStartupFinished` (never `*`) and expanding a node reads only that node's children.
- **Verification:** `npx vitest run src/core/vault`; `npm run check`; first CI run produces `agentdesk-0.0.1.vsix`.
- **Risk:** low.
- **Self-check:** no — 14 files, ~500 lines.

## S-02: Git-guard write-locks a vault inside a git work tree
- **Outcome (1 sentence):** When the vault path is inside a git working tree or under any project repo path, a blocking error appears and the write lock rejects every vault write until the setting is fixed.
- **Why now / depends on:** The main safety guarantee must exist before the first write. Also adds lint/format. Depends on S-01.
- **Files (estimated, with path):** `src/core/git/gitExec.ts`, `src/core/git/gitGuard.ts`, `src/core/git/gitGuard.test.ts`, `src/core/vault/writeLock.ts`, `src/ui/features/vaultGuard.ts`, `package.json`, `eslint.config.mjs`, `.prettierrc`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `vaultPath` inside a git repo, When activating, Then a modal error names the repo root and writes are locked.
  2. Given `vaultPath = c:\Code\shop-backend\notes` and a project repo `C:\code\shop-backend`, When checking, Then it is blocked (case- and separator-insensitive on Windows).
  3. Given the vault folder doesn't exist yet, When checking, Then the nearest existing ancestor is tested.
  4. Given a blocked vault, When `vaultPath` changes to a valid path, Then the lock clears without a reload.
  5. Given `git` isn't on PATH, When checking, Then the vault stays locked with "git not found".
- **Verification:** `npx vitest run src/core/git`; `npm run check`.
- **Risk:** med — git subprocess and path normalization on Windows.
- **Self-check:** no — 8 files, ~450 lines, 1 integration (git CLI).

## S-03: "New Project" writes project.md atomically
- **Outcome (1 sentence):** `AgentDesk: New Project` creates `projects/<slug>/project.md` (and `agentdesk.json` on the first write) via temp-write-then-rename, and the project appears in the tree.
- **Why now / depends on:** First write path, reused by everything. Adds the smoke test and the cross-window vault lock (see "Several windows, one vault"), because `agentdesk.json` is shared by every open window. Depends on S-02.
- **Files (estimated, with path):** `src/core/vault/atomicWrite.ts`, `src/core/vault/atomicWrite.test.ts`, `src/core/vault/sharedLock.ts`, `src/core/vault/sharedLock.test.ts`, `src/core/vault/vaultWriter.ts`, `src/core/vault/vaultWriter.test.ts`, `src/ui/features/projects.ts`, `package.json`, `test/smoke/activation.test.ts`, `.vscode-test.mjs`, `.github/workflows/ci.yml`
- **Migration:** yes — `agentdesk.json` v1 (`schemaVersion`, `labels: []`, phases snapshot).
- **Acceptance criteria:**
  1. Given an unlocked vault, When "Shop Backend" with icon, color and repo `C:\code\shop-backend` is entered, Then `project.md` has that front-matter and the tree shows it.
  2. Given a locked vault, When the command runs, Then nothing is written.
  3. Given the rename step fails, When the write aborts, Then the old content is intact and no temp file remains.
  4. Given `rename` throws EPERM/EBUSY on Windows, When writing, Then it retries with backoff before failing.
  5. Given the smoke test in CI, When it runs, Then the extension activates and `agentdesk.newProject` is registered.
  6. Given another window holds the vault lock or has changed `agentdesk.json` since it was read, When this window saves it, Then it waits for the lock, re-reads the file and both changes survive; a lock whose heartbeat is older than 30 s is taken over.
- **Verification:** `npx vitest run src/core/vault`; `npm run check`; smoke test runs in CI.
- **Risk:** med — Windows rename semantics; new test harness.
- **Self-check:** no — 11 files, ~750 lines, 1 integration (test-electron).

## S-04: Vault watcher keeps the catalog and tree live
- **Outcome (1 sentence):** Hand edits in the vault (new, changed, moved files) update the in-memory catalog and the tree within 1 s, without a reload.
- **Why now / depends on:** Performance rule 3: every later consumer reads this catalog. Depends on S-03. Can run in parallel with S-05.
- **Files (estimated, with path):** `src/core/vault/catalog.ts`, `src/core/vault/catalog.test.ts`, `src/core/vault/changeBatcher.ts`, `src/core/vault/changeBatcher.test.ts`, `src/ui/features/vaultWatcher.ts`, `src/ui/tree/agentDeskTree.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given a project folder copied into `projects/`, When the watcher fires, Then it appears within 1 s.
  2. Given 20 saves of one file within 1 s, When processed, Then the tree refreshes at most twice.
  3. Given our own atomic write, When the watcher fires, Then the temp file never appears.
  4. Given `vaultPath` changes, When updated, Then the old watcher is disposed and the catalog reloads from the new path.
- **Verification:** `npx vitest run src/core/vault`; `npm run check`.
- **Risk:** med — watching outside the workspace on Windows may need an `fs.watch` fallback.
- **Self-check:** no — 6 files, ~400 lines.

## S-05: Chat panel round-trip with the echo provider
- **Outcome (1 sentence):** `AgentDesk: New Session` opens a chat webview in which a sent message streams back from the echo provider through the `AgentProvider` interface.
- **Why now / depends on:** Proves React + Vite + strict CSP + typed protocol + provider interface; the echo provider stays the CI test double. The event types in `providers/types.ts` follow the union proposed in `docs/provider-events.md` (S-00). Depends on S-03 and S-00. Can run in parallel with S-04.
- **Files (estimated, with path):** `src/providers/types.ts`, `src/providers/echo/echoProvider.ts`, `src/shared/protocol/chat.ts`, `src/shared/protocol/chat.test.ts`, `src/ui/webviews/chatPanel.ts`, `src/ui/features/chat.ts`, `webview-ui/vite.config.ts`, `webview-ui/tsconfig.json`, `webview-ui/src/chat/main.tsx`, `webview-ui/src/chat/ChatApp.tsx`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given Test mode, When "hello" is sent, Then "echo: hello" arrives in ≥ 2 deltas.
  2. Given the webview HTML, When inspected, Then the CSP is `default-src 'none'` with nonce scripts.
  3. Given a malformed webview message, When received, Then the protocol guard rejects and logs it.
  4. Given light and dark themes, When rendered, Then all colors come from `--vscode-*` variables.
  5. Given 200 deltas per second, When streaming, Then they reach the webview in batches at most every 50 ms.
- **Verification:** `npx vitest run src/shared/protocol`; `npm run check`.
- **Risk:** med — first webview: CSP, asset URIs, two tsconfigs.
- **Self-check:** no — 11 files, ~850 lines, 1 crossing.

---

# Lane A — Vault, tree, board

## S-06: Manage work items from the tree
- **Outcome (1 sentence):** Work items can be created under a project, renamed, moved between configurable phases and opened in the OS file explorer from the tree, each change written to `item.md`.
- **Why now / depends on:** Second core concept; phases drive the board. Depends on S-04.
- **Files (estimated, with path):** `src/core/model/phases.ts`, `src/core/model/phases.test.ts`, `src/core/vault/slug.ts`, `src/core/vault/itemRepo.ts`, `src/core/vault/itemRepo.test.ts`, `src/ui/features/items.ts`, `src/ui/features/vaultFolder.ts`, `src/ui/tree/nodes/itemNode.ts`, `package.json`
- **Migration:** yes — `item.md` v1 (`key`, `title`, `phase`, `phaseChangedAt`, `labels[]`, `branch`, `worktree`, `pinned[]`, `created`, `updated`, `archived`).
- **Acceptance criteria:**
  1. Given key `SHOP-482`, title "Checkout discount codes", When created, Then `items/SHOP-482-checkout-discount-codes/` has `item.md` (phase New), `context/` and `sessions/`, and the tree shows it with a `[New]` badge.
  2. Given a title with `:?*<>|` or `CON`, When slugged, Then the folder name is valid on Windows; a collision gets `-2`.
  3. Given "Change Phase → Implementation", When picked, Then `phase` and `phaseChangedAt` are written and the body is unchanged.
  4. Given "Rename", When confirmed, Then only `title` changes; the folder stays.
  5. Given a hand-edited unknown phase "QA", When rendered, Then it shows with a warning and the picker still works; invalid `agentdesk.phases` entries fall back to defaults.
  6. Given "Open Vault Folder" on a project or item, When clicked, Then the folder is revealed in the OS.
- **Verification:** `npx vitest run src/core/model src/core/vault`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 9 files, ~800 lines.

## S-07: Edit project appearance and settings
- **Outcome (1 sentence):** "Edit Project" changes name, icon, color, repo paths and default provider in `project.md`, and the tree shows the icon tinted in the project color.
- **Why now / depends on:** Completes project editing (removal = archive, S-15). Depends on S-06.
- **Files (estimated, with path):** `src/core/vault/vaultWriter.ts`, `src/core/vault/vaultWriter.test.ts`, `src/core/model/projectColors.ts`, `src/ui/features/projects.ts`, `src/ui/tree/nodes/projectNode.ts`, `package.json` (`contributes.colors` palette)
- **Migration:** no
- **Acceptance criteria:**
  1. Given color `orange`, When saved, Then the tree icon uses the `agentdesk.projectColor.orange` theme color.
  2. Given an emoji icon, When saved, Then the tree shows it as a label prefix.
  3. Given hand-written body text, When front-matter is saved, Then the body is preserved byte-for-byte.
  4. Given a new name, When saved, Then the folder slug is unchanged.
- **Verification:** `npx vitest run src/core/vault/vaultWriter.test.ts`; `npm run check`.
- **Risk:** low — tree tints are a fixed palette (hex is used only in webviews and the status bar).
- **Self-check:** no — 6 files, ~350 lines.

## S-08: Labels
- **Outcome (1 sentence):** Labels can be created inline, assigned to work items, and renamed, recolored or deleted, with renames and deletes applied to every `item.md` that uses them.
- **Why now / depends on:** Fourth core concept. Depends on S-06.
- **Files (estimated, with path):** `src/core/vault/labelRepo.ts`, `src/core/vault/labelRepo.test.ts`, `src/core/vault/bulkItemUpdate.ts`, `src/core/vault/bulkItemUpdate.test.ts`, `src/ui/features/labels.ts`, `src/ui/tree/nodes/itemNode.ts`, `package.json`
- **Migration:** yes — `agentdesk.json` `labels[]` `{ name, color }`.
- **Acceptance criteria:**
  1. Given "Labels…" on SHOP-482, When "backend" is typed and a color picked, Then the label is in `agentdesk.json`, `item.md` has `labels: [backend]`, and the tree shows it.
  2. Given "backend" on 3 items, When renamed to "api", Then all 3 items and `agentdesk.json` say "api".
  3. Given a delete, When confirmed, Then it is removed everywhere.
  4. Given one item file is locked during a rename, When it fails, Then the others are updated, the failure is named, and a rerun completes it.
  5. Given an unknown label in `item.md`, When rendered, Then it shows in a neutral color.
- **Verification:** `npx vitest run src/core/vault`; `npm run check`.
- **Risk:** med — multi-file update isn't transactional.
- **Self-check:** no — 7 files, ~600 lines.

## S-09: Status bar shows the active work item
- **Outcome (1 sentence):** Setting a work item active (tree menu or status bar QuickPick) shows `$(icon) Project › KEY · Phase` in the project color, persisted per workspace in `workspaceState`.
- **Why now / depends on:** Default for new sessions; target for branch detection (S-29). Depends on S-06.
- **Files (estimated, with path):** `src/core/model/activeItemLabel.ts`, `src/core/model/activeItemLabel.test.ts`, `src/ui/features/statusBar.ts`, `package.json`, `test/smoke/activation.test.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given SHOP-482 active, When rendered, Then the status bar reads "$(cart) Shop Backend › SHOP-482 · Implementation" in the project color.
  2. Given a phase change, When written, Then the status bar updates.
  3. Given a reload, When activating, Then the active item is restored.
  4. Given any of these actions, When done, Then no `.vscode/settings.json` was created or changed (smoke test).
- **Verification:** `npx vitest run src/core/model`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 5 files, ~250 lines.

## S-10: Kanban board with drag between phases
- **Outcome (1 sentence):** `AgentDesk: Open Board` shows one column per phase and one card per non-archived work item (color stripe, key, title, labels), and dragging a card to another column writes its new phase.
- **Why now / depends on:** Section 5.2. Depends on S-06, S-08, S-05 (webview setup).
- **Files (estimated, with path):** `src/core/board/boardModel.ts`, `src/core/board/boardModel.test.ts`, `src/shared/protocol/board.ts`, `src/ui/webviews/boardPanel.ts`, `src/ui/features/board.ts`, `webview-ui/vite.config.ts`, `webview-ui/src/board/main.tsx`, `webview-ui/src/board/BoardApp.tsx`, `webview-ui/src/board/Column.tsx`, `webview-ui/src/board/Card.tsx`, `webview-ui/src/board/dnd.test.tsx`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given items in New, Implementation and Review, When the board opens, Then each sits in its column, built from the catalog (no file reads).
  2. Given a hand edit of `phase`, When saved, Then the card moves within 1 s.
  3. Given SHOP-482 dropped on Review, When the drop ends, Then `item.md` has `phase: Review` and a new `phaseChangedAt`.
  4. Given a locked vault, When a card is dropped, Then it snaps back with an error.
  5. Given keyboard use (Space, arrows, Space), When moving a card, Then the phase changes.
- **Verification:** `npx vitest run src/core/board webview-ui/src/board`; `npm run check`.
- **Risk:** med — DnD in a webview, keyboard accessibility.
- **Self-check:** no — 12 files, ~1,000 lines, 1 crossing.

## S-11: Board cards show live state and can be filtered
- **Outcome (1 sentence):** Cards show branch, session count, a live running/needs-input dot and a subtle "Move to Review?" hint, and a filter bar narrows them by project, label, provider and free text with a "show Done" toggle.
- **Why now / depends on:** Section 5.2 and 7.10. Depends on S-10; live dot uses session status once S-21 lands (shows nothing before that).
- **Files (estimated, with path):** `src/core/board/boardModel.ts`, `src/core/board/boardModel.test.ts`, `src/core/board/phaseHint.ts`, `src/core/board/phaseHint.test.ts`, `src/shared/boardFilter.ts`, `src/shared/boardFilter.test.ts`, `src/shared/protocol/board.ts`, `src/ui/webviews/boardPanel.ts`, `webview-ui/src/board/Card.tsx`, `webview-ui/src/board/FilterBar.tsx`, `webview-ui/src/board/BoardApp.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given SHOP-482 with a branch and 2 sessions, When rendered, Then the card shows both.
  2. Given a session starts running, When status changes, Then the dot appears within 1 s.
  3. Given project and label filters, When applied, Then only matching cards remain, and the filter is restored on reopen.
  4. Given provider = claude-code, When applied, Then only items with a Claude session show.
  5. Given all sessions idle and files touched since the last phase change, When rendered in Implementation, Then the hint shows and moves the card only when clicked.
- **Verification:** `npx vitest run src/core/board src/shared`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 11 files, ~800 lines, 1 crossing.

## S-12: Work item detail panel
- **Outcome (1 sentence):** Clicking a card opens a detail panel with rendered notes ("Edit Notes" opens `item.md`), context files, the sessions list (click to resume), branch/worktree and `handoff.md` if present.
- **Why now / depends on:** Section 5.2. Depends on S-10 and, cross-lane, S-19 (session resume).
- **Files (estimated, with path):** `src/core/item/itemDetails.ts`, `src/core/item/itemDetails.test.ts`, `src/shared/protocol/item.ts`, `src/ui/webviews/itemPanel.ts`, `src/ui/features/itemPanel.ts`, `webview-ui/vite.config.ts`, `webview-ui/src/item/main.tsx`, `webview-ui/src/item/ItemApp.tsx`, `webview-ui/src/board/Card.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given SHOP-482, When its card is clicked, Then the panel shows notes, context files, sessions and branch.
  2. Given a session row, When clicked, Then it opens in the chat panel.
  3. Given "Edit Notes", When saved in the editor, Then the panel refreshes.
  4. Given no `handoff.md`, When rendered, Then it says "No handoff yet".
- **Verification:** `npx vitest run src/core/item`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 9 files, ~650 lines, 1 crossing.

## S-13: Context files and pinned context
- **Outcome (1 sentence):** "Add Files…" copies chosen files into the item's `context/` folder, and files pinned to a work item (panel or Explorer menu) are stored in `item.md` and injected into every new session for that item.
- **Why now / depends on:** Sections 5.2 and 7.9. Depends on S-12 and, cross-lane, S-20 (system context builder).
- **Files (estimated, with path):** `src/core/vault/contextRepo.ts`, `src/core/vault/contextRepo.test.ts`, `src/core/context/systemContext.ts`, `src/core/context/systemContext.test.ts`, `src/core/vault/itemRepo.ts`, `src/ui/features/contextFiles.ts`, `src/ui/webviews/itemPanel.ts`, `src/shared/protocol/item.ts`, `webview-ui/src/item/ItemApp.tsx`, `package.json`
- **Migration:** no (`pinned[]` exists; its path format is fixed here: `vault:context/…` / `repo:<repo-name>/…`)
- **Acceptance criteria:**
  1. Given `spec.pdf` and `notes.txt` picked, When added, Then both are in `context/` and listed within 1 s; a duplicate name gets `-2`; > 50 MB asks first.
  2. Given a locked vault or a copy failing halfway, When adding, Then nothing (or no partial file) is left behind.
  3. Given `context/ticket.md` and repo file `docs/pricing.md` pinned, When a new session starts, Then both contents are in its system context.
  4. Given pins over the context budget, When building, Then later pins are truncated with a marker; a deleted pin is skipped and shown as missing.
- **Verification:** `npx vitest run src/core/vault src/core/context`; `npm run check`.
- **Risk:** low/med.
- **Self-check:** no — 10 files, ~650 lines, 1 crossing.

## S-14: Drop files onto the detail panel
- **Outcome (1 sentence):** Files dropped onto the detail panel from Windows Explorer or VS Code's Explorer are copied into `context/` through the same path as "Add Files…", with a hint when VS Code needs Shift held.
- **Why now / depends on:** Convenience on top of S-13; may be accepted with Shift-drop. Depends on S-13.
- **Files (estimated, with path):** `webview-ui/src/item/ContextDropZone.tsx`, `webview-ui/src/item/ContextDropZone.test.tsx`, `src/shared/protocol/item.ts`, `src/ui/webviews/itemPanel.ts`, `src/core/vault/contextRepo.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `spec.pdf` dragged from Windows Explorer (Shift held if needed), When dropped, Then it is copied and listed.
  2. Given a file from VS Code's Explorer, When dropped, Then it is copied from its URI.
  3. Given a drag enters, When hovering, Then "Hold Shift to drop" shows.
  4. Given a 20 MB OS file, When dropped, Then it arrives in chunks and is complete or absent.
- **Verification:** `npx vitest run webview-ui/src/item`; manual drop test on Windows; `npm run check`.
- **Risk:** med.
- **Self-check:** no — 5 files, ~300 lines, 1 crossing.

## S-15: Archive, restore and auto-archive
- **Outcome (1 sentence):** Work items, sessions and whole projects can be archived into `archive/…` and restored in one click, and items in Done longer than `agentdesk.autoArchiveDays` (default 14) are archived automatically with an Undo.
- **Why now / depends on:** Sections 3, 5.1, 7.7. Depends on S-06 and, cross-lane, S-19 (session files, for session archiving). Folder moves and the daily job run under the vault lock from S-03.
- **Files (estimated, with path):** `src/core/vault/archiveRepo.ts`, `src/core/vault/archiveRepo.test.ts`, `src/core/workflow/autoArchive.ts`, `src/core/workflow/autoArchive.test.ts`, `src/ui/features/archive.ts`, `src/ui/tree/nodes/archiveNode.ts`, `src/ui/tree/agentDeskTree.ts`, `package.json`
- **Migration:** yes — `archive/` layout.
- **Acceptance criteria:**
  1. Given SHOP-482, When archived, Then it moves under `archive/…` with `archived: true` and shows only under Archive; Restore moves it back.
  2. Given a session, When archived, Then it keeps its `workItem` link; restoring it into an archived item offers to restore the item too.
  3. Given a project with a running session, When archiving, Then it is refused.
  4. Given a locked file (EBUSY), When archiving, Then nothing is half-moved and the file is named.
  5. Given items in Done for 15 and 13 days, When the daily job runs, Then only the first is archived; `autoArchiveDays: 0` disables it; Undo restores the batch.
  6. Given two windows open, When the daily job is due or both archive the same item, Then the moves run under the vault lock in one window only, and the other window sees the result through its watcher.
- **Verification:** `npx vitest run src/core/vault/archiveRepo.test.ts src/core/workflow`; `npm run check`.
- **Risk:** med — folder moves on Windows with open handles.
- **Self-check:** no — 8 files, ~800 lines.

## S-16: Board search and archived cards
- **Outcome (1 sentence):** The board's search box queries the search index (full filter syntax) to limit cards, and a "show archived" toggle shows archived items greyed out with a Restore action.
- **Why now / depends on:** Sections 5.2 and 6. Depends on S-15 and, cross-lane, S-34 (filter syntax).
- **Files (estimated, with path):** `src/core/board/boardModel.ts`, `src/core/board/boardModel.test.ts`, `src/shared/protocol/board.ts`, `src/ui/webviews/boardPanel.ts`, `webview-ui/src/board/FilterBar.tsx`, `webview-ui/src/board/BoardApp.tsx`, `webview-ui/src/board/Card.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given "rounding", When typed, Then only items with a matching session remain within 300 ms of typing stopping.
  2. Given `label:backend`, When typed, Then it filters like the QuickPick.
  3. Given "show archived", When on, Then archived items appear greyed in their last column and can't be dragged.
  4. Given Restore on such a card, When clicked, Then the item is restored.
- **Verification:** `npx vitest run src/core/board`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 7 files, ~350 lines, 1 crossing.

## S-17: Today view
- **Outcome (1 sentence):** The tree's Today node lists running and needs-input sessions, items updated in the last 3 days, and a "Stale" group of items in Implementation or Review with no activity for 7+ days, updating live.
- **Why now / depends on:** Section 7.5. Depends on S-06 and, cross-lane, S-21 (session status).
- **Files (estimated, with path):** `src/core/workflow/today.ts`, `src/core/workflow/today.test.ts`, `src/ui/tree/nodes/todayNode.ts`, `src/ui/tree/agentDeskTree.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given one running and one needs-input session, When rendered, Then both are under Today.
  2. Given items updated 2 and 4 days ago, When rendered, Then only the first is under Today.
  3. Given an item in Review idle for 8 days, When rendered, Then it is under Stale; one in New idle for 30 days is not.
  4. Given a session's status changes, When it happens, Then Today updates within 1 s.
- **Verification:** `npx vitest run src/core/workflow/today.test.ts`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 4 files, ~250 lines.

---

# Lane B — Chat core

## S-18: Copilot chat via vscode.lm with markdown rendering
- **Outcome (1 sentence):** Messages in a session are answered by a Copilot model from `vscode.lm`, streamed as markdown with highlighted code blocks (Copy, Insert at Cursor), and Stop cancels the request.
- **Why now / depends on:** First real provider. Depends on S-05.
- **Files (estimated, with path):** `src/providers/lm/lmProvider.ts`, `src/providers/lm/lmMessages.ts`, `src/providers/lm/lmMessages.test.ts`, `src/providers/registry.ts`, `src/ui/webviews/chatPanel.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/ChatApp.tsx`, `webview-ui/src/chat/Markdown.tsx`, `webview-ui/src/chat/CodeBlock.tsx`, `webview-ui/src/chat/markdown.test.tsx`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given Copilot signed in, When a question is sent, Then the reply streams as markdown.
  2. Given no Copilot model or a declined consent dialog, When sending, Then a readable error shows and the session is in `error`.
  3. Given Stop during streaming, When clicked, Then the request is cancelled and the partial text stays.
  4. Given a second message, When sent, Then the earlier turns are included.
  5. Given model output with `<img src=x onerror=…>`, When rendered, Then it is escaped.
  6. Given a long reply streaming, When batches arrive, Then only the last markdown block re-renders.
  7. Given "Insert at Cursor", When clicked, Then the code goes into the last active editor, or a notice says none is open.
- **Verification:** `npx vitest run src/providers/lm webview-ui/src/chat`; manual check against Copilot; `npm run check`.
- **Risk:** med — consent flow, model availability, sanitization under CSP.
- **Self-check:** no — 11 files, ~1,000 lines, 1 crossing, 1 integration (`vscode.lm`).

## S-19: Sessions are saved, resumed, titled and moved
- **Outcome (1 sentence):** Every session is written to a markdown transcript after each turn, appears in the tree, reopens with its full history, gets an auto-title after the first exchange (manual rename wins), and can be moved to another work item.
- **Why now / depends on:** The vault is the source of truth; search, handoff and every provider build on this file format. The turn kinds follow `docs/provider-events.md` (S-00), so SDK tool calls, permission requests and shell commands fit without a format change. Depends on S-18, S-04.
- **Files (estimated, with path):** `src/core/session/sessionFile.ts`, `src/core/session/sessionFile.test.ts`, `src/core/session/autoTitle.ts`, `src/core/session/autoTitle.test.ts`, `src/core/vault/sessionRepo.ts`, `src/core/vault/sessionRepo.test.ts`, `src/ui/chat/chatController.ts`, `src/ui/features/sessions.ts`, `src/ui/tree/nodes/sessionNode.ts`, `src/providers/lm/lmProvider.ts`, `webview-ui/src/chat/ChatApp.tsx`, `package.json`
- **Migration:** yes — session file v1 (`id`, `title`, `titleSource`, `workItem`, `provider`, `model`, `status`, `created`, `updated`, `archived`, `filesTouched[]`, `summary`; body with HTML-comment turn markers).
- **Acceptance criteria:**
  1. Given a completed exchange, When the turn ends, Then `…/sessions/<date>-<slug>.md` exists and the tree lists it, newest first.
  2. Given a reply containing `## Assistant` and nested fences, When saved and parsed, Then it round-trips exactly; a file with broken markers opens read-only with a warning.
  3. Given a saved session, When opened, Then all turns render and the next message carries the history; a history over the model limit drops the oldest turns with a notice.
  4. Given the first exchange, When it completes, Then the title is ≤ 6 words and the file is renamed; after a manual rename the title never changes.
  5. Given "Move to Work Item…", When picked, Then the file moves to that item's `sessions/` and an open panel keeps saving to the new path.
  6. Given many session files, When the tree expands an item, Then only their front-matter is read.
- **Verification:** `npx vitest run src/core/session src/core/vault`; `npm run check`.
- **Risk:** med — the transcript format is effectively permanent.
- **Self-check:** no — 12 files, ~1,300 lines, 1 crossing, 1 migration.

## S-20: Sessions inside work items, with context and model choice
- **Outcome (1 sentence):** A session started from a work item runs with `cwd` = worktree or repo, the item's `context/` as an extra readable folder and a generated system context, shows project, item, phase and model in its header, and offers a model picker that defaults to the project's model.
- **Why now / depends on:** Ties chat to the work-item model. Depends on S-19 and, cross-lane, S-06.
- **Files (estimated, with path):** `src/core/context/systemContext.ts`, `src/core/context/systemContext.test.ts`, `src/providers/types.ts`, `src/providers/lm/lmProvider.ts`, `src/ui/chat/chatController.ts`, `src/ui/features/sessions.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/ChatHeader.tsx`, `src/core/vault/vaultWriter.ts`, `package.json`
- **Migration:** yes — `project.md` `defaultModel`.
- **Acceptance criteria:**
  1. Given SHOP-482 with notes and 2 context files, When a session starts, Then the system context contains title, key, phase, notes and both file names; notes over the budget are truncated with a marker.
  2. Given a worktree, When starting, Then `cwd` is the worktree, else `repos[0]`; a project without repos offers "Edit Project" instead.
  3. Given an active item, When "New Session" runs from the palette, Then it uses that item.
  4. Given the header, When rendered, Then it shows project icon/color, item, phase and model.
  5. Given two Copilot models, When one is picked mid-session, Then the next message uses it and front-matter records it; an unavailable project default falls back with a notice.
- **Verification:** `npx vitest run src/core/context`; `npm run check`.
- **Risk:** low/med.
- **Self-check:** no — 10 files, ~700 lines, 1 crossing.

## S-21: Session status, needs-input badge and notifications
- **Outcome (1 sentence):** Sessions show live status (`idle`, `running`, `needs-input`, `error`, `done`) in the tree of every open window with a needs-input count on the view badge, and a notification with "Open" appears when a hidden session finishes or needs input, unless turned off globally or per project.
- **Why now / depends on:** Section 2 status, 7.6 notifications; feeds the board dot and Today. Implements rules 1 and 2 of "Several windows, one vault". Depends on S-19.
- **Files (estimated, with path):** `src/core/session/statusMachine.ts`, `src/core/session/statusMachine.test.ts`, `src/core/session/statusBus.ts`, `src/core/session/statusPublisher.ts`, `src/core/session/statusPublisher.test.ts`, `src/core/workflow/notifyPolicy.ts`, `src/core/workflow/notifyPolicy.test.ts`, `src/ui/chat/chatController.ts`, `src/ui/tree/nodes/sessionNode.ts`, `src/ui/tree/agentDeskTree.ts`, `src/ui/features/notifications.ts`, `package.json`
- **Migration:** yes — `project.md` `notify`.
- **Acceptance criteria:**
  1. Given a message is sent, When streaming starts, Then the session shows `running` and its item a running dot.
  2. Given two sessions waiting on prompts, When rendered, Then both show "? needs input" and the view badge shows 2.
  3. Given status changes during a turn, When they happen, Then nothing is written to the vault; after a restart nothing shows `running` or `needs-input`.
  4. Given a session waiting for input in window A, When window B renders its tree, Then B shows it as "? needs input" and counts it in the badge within 2 s; when window A dies, the entry disappears once its heartbeat is 30 s old.
  5. Given a session live in window A, When it is opened in window B, Then it opens read-only with a notice naming window A's folder.
  6. Given a hidden panel, When its session finishes or needs input, Then the owning window shows a notification with "Open"; a visible, focused panel gets none, and none appears with `notify: false` on the project or `agentdesk.notifications` off.
  7. Given "Mark as Done", When clicked, Then the status is `done` and persisted.
- **Verification:** `npx vitest run src/core/session src/core/workflow`; `npm run check`.
- **Risk:** low/med — status files and heartbeats across windows.
- **Self-check:** no — 12 files, ~850 lines.

## S-22: Agent tools with inline permission prompts
- **Outcome (1 sentence):** The `vscode.lm` provider runs a tool loop with read-only tools (`read_file`, `list_files`, `search_text`) limited to `cwd` and the context folder, plus a `propose_edit` tool that pauses for an inline Approve / Deny / Always-for-this-session prompt and applies changes through `WorkspaceEdit`.
- **Why now / depends on:** The agent part of section 4; the permission broker is reused by every later provider. Depends on S-20, S-21.
- **Files (estimated, with path):** `src/core/agent/pathPolicy.ts`, `src/core/agent/pathPolicy.test.ts`, `src/core/agent/permissionBroker.ts`, `src/core/agent/permissionBroker.test.ts`, `src/providers/lm/toolLoop.ts`, `src/providers/lm/toolLoop.test.ts`, `src/providers/lm/tools/readOnlyTools.ts`, `src/providers/lm/tools/proposeEdit.ts`, `src/providers/lm/lmProvider.ts`, `src/ui/chat/chatController.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/ToolCall.tsx`, `webview-ui/src/chat/PermissionPrompt.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given "what does checkout.ts do?", When the model calls `read_file`, Then a collapsed tool entry appears and the answer uses the file.
  2. Given a path outside the allowed roots or a symlink escaping them, When requested, Then the tool returns "denied".
  3. Given a proposed edit, When Approve is clicked, Then it is applied (undoable); Deny returns "denied" and changes nothing.
  4. Given "Always for this session", When the same tool asks again, Then it applies without a prompt until the panel closes.
  5. Given a pending prompt, When the panel closes, Then the request resolves as denied; while pending the session shows `needs-input`.
  6. Given a model that keeps calling tools, When 15 iterations are reached, Then the loop stops; outputs over 64 KB are truncated for the model (the transcript keeps the full output).
- **Verification:** `npx vitest run src/core/agent src/providers/lm`; `npm run check`.
- **Risk:** med/high — tool-calling quality varies between Copilot models.
- **Self-check:** no — 13 files, ~1,300 lines, 1 crossing.

## S-23: Files touched with diffs
- **Outcome (1 sentence):** Every applied agent edit is recorded in the session's `filesTouched`, shown as chips in the chat and in a tree menu "Reveal Files Touched", each opening `vscode.diff` against a pre-edit snapshot.
- **Why now / depends on:** Section 4/5.3. Depends on S-22.
- **Files (estimated, with path):** `src/core/session/filesTouched.ts`, `src/core/session/filesTouched.test.ts`, `src/core/session/snapshotStore.ts`, `src/ui/diff/snapshotContentProvider.ts`, `src/ui/chat/chatController.ts`, `src/ui/features/sessions.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/FilesTouched.tsx`, `package.json`
- **Migration:** yes — snapshot store layout in global storage.
- **Acceptance criteria:**
  1. Given an approved edit, When applied, Then the file is in `filesTouched` and a chip appears.
  2. Given a chip, When clicked, Then the diff shows pre-edit vs. current; a new file diffs against empty.
  3. Given two edits to one file, When recorded, Then it appears once with the first snapshot as baseline.
  4. Given "Reveal Files Touched", When run, Then a QuickPick lists the files and opens the diff (or the plain file without a snapshot).
- **Verification:** `npx vitest run src/core/session`; `npm run check`.
- **Risk:** med — snapshot disk use (retention policy is in the backlog).
- **Self-check:** no — 9 files, ~650 lines, 1 crossing.

## S-24: Flag agent writes that target or copy the vault
- **Outcome (1 sentence):** A proposed agent write into the vault, or whose content matches a vault context file, is flagged red in the permission prompt and can only be approved individually, never via "Always", and files the agent created or changed by other means (a shell command) are found by comparing `git status` before and after each turn and flagged the same way.
- **Why now / depends on:** Section 8 second line of defence; must exist before the SDK providers. Both SDK agents have a shell, so a permission-prompt check alone misses `cp`; the per-turn check works for every provider and also feeds files touched. Depends on S-22, S-23, S-04.
- **Files (estimated, with path):** `src/core/safety/vaultLeakDetector.ts`, `src/core/safety/vaultLeakDetector.test.ts`, `src/core/safety/vaultFingerprints.ts` (context text files only, off the main thread, cached by mtime), `src/core/git/turnChanges.ts`, `src/core/git/turnChanges.test.ts`, `src/core/agent/permissionBroker.ts`, `src/ui/chat/chatController.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/PermissionPrompt.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given a write to `C:\AgentDeskVault\…`, When proposed, Then it is flagged "writes into the vault".
  2. Given content equal to `context/ticket.md` (line endings ignored), When proposed, Then it is flagged "copies vault file ticket.md".
  3. Given ≥ 10 consecutive identical lines from a context file, When proposed, Then it is flagged.
  4. Given "Always" active, When a flagged write arrives, Then it still prompts.
  5. Given a turn during which `docs/ticket.md` appeared in the repo with the content of `context/ticket.md` and no edit was proposed, When the turn ends, Then the chat shows a red "vault content copied to docs/ticket.md" notice with "Delete File" and "Keep", and the file is added to `filesTouched`.
  6. Given files that were already modified before the turn, or a `cwd` that isn't a git repo, When the turn ends, Then only files changed during the turn are reported, and without a repo the check is skipped.
- **Verification:** `npx vitest run src/core/safety`; `npm run check`.
- **Risk:** med/high — thresholds trade false alarms against misses.
- **Self-check:** no — 9 files, ~750 lines, 1 crossing.

## S-25: @file and #context mentions
- **Outcome (1 sentence):** Typing `@` in the chat input suggests workspace files and `#` suggests the work item's vault context files, and the chosen file's content is attached to the next message.
- **Why now / depends on:** Section 5.3. Depends on S-20.
- **Files (estimated, with path):** `webview-ui/src/chat/MentionInput.tsx`, `src/shared/protocol/chat.ts`, `src/ui/chat/chatController.ts`, `src/core/context/attachments.ts`, `src/core/context/attachments.test.ts`, `src/core/vault/contextRepo.ts`, `src/providers/lm/lmMessages.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `@chec`, When typing, Then `src/checkout.ts` is suggested within 300 ms.
  2. Given `#tic` in SHOP-482, When typing, Then `ticket.md` is suggested; in an Inbox session `#` shows "No work item".
  3. Given a selected file, When sent, Then its content is in the request and a chip shows on the message; over 100 KB is truncated with a notice.
  4. Given a PDF in `context/`, When listed, Then it is marked "not attachable yet" until PDF text exists (S-33).
- **Verification:** `npx vitest run src/core/context`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 7 files, ~500 lines, 1 crossing.

## S-26: Handoff notes and one-click Continue
- **Outcome (1 sentence):** "Wrap Up" asks the provider for a summary (done, open questions, next steps) saved to the session and the item's `handoff.md`, new sessions in the item get it as context, "Continue" starts one in one click, and the detail panel lists files touched across all the item's sessions.
- **Why now / depends on:** Section 7.4 ("resuming after two weeks takes one click"). Depends on S-23 and, cross-lane, S-12.
- **Files (estimated, with path):** `src/core/workflow/handoff.ts`, `src/core/workflow/handoff.test.ts`, `src/core/context/systemContext.ts`, `src/core/item/itemDetails.ts`, `src/core/item/itemDetails.test.ts`, `src/ui/chat/chatController.ts`, `src/ui/features/handoff.ts`, `src/ui/webviews/itemPanel.ts`, `src/shared/protocol/item.ts`, `webview-ui/src/chat/ChatHeader.tsx`, `webview-ui/src/item/ItemApp.tsx`
- **Migration:** yes — `handoff.md` format.
- **Acceptance criteria:**
  1. Given "Wrap Up", When clicked, Then `summary` is set and `handoff.md` has the 3 sections and a link to the session; the previous version is kept as `handoff.prev.md`.
  2. Given the provider call fails, When wrapping up, Then the old `handoff.md` is unchanged.
  3. Given a `handoff.md`, When a new session starts, Then it is in the system context.
  4. Given "Continue", When clicked, Then a new session opens seeded with the handoff; without one, the last session resumes.
  5. Given 2 sessions touched `checkout.ts`, When the panel renders, Then it is listed once with both sessions and opens the diff.
- **Verification:** `npx vitest run src/core/workflow src/core/item`; `npm run check`.
- **Risk:** med — summary quality.
- **Self-check:** no — 11 files, ~800 lines, 1 crossing (two webviews, one protocol module each — counted as one crossing: same boundary).

---

# Lane C — Git workflow and search

## S-27: Repo-local context folder via .git/info/exclude
- **Outcome (1 sentence):** With `agentdesk.allowRepoLocalContext = true`, "Create Repo-Local Context Folder" creates the folder and adds it to `.git/info/exclude` (never `.gitignore`); otherwise the command is hidden.
- **Why now / depends on:** Section 8; needs only `gitExec`, so lane C can start right after the foundation. Depends on S-02.
- **Files (estimated, with path):** `src/core/git/localExclude.ts`, `src/core/git/localExclude.test.ts`, `src/ui/features/repoContext.ts`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given the setting on, When run in a repo, Then `.agentdesk-context/` exists, is listed in `.git/info/exclude`, and `git status` doesn't show it.
  2. Given a worktree, When run, Then the entry goes into the common git dir's `info/exclude`.
  3. Given the entry exists, When run again, Then it isn't duplicated.
  4. Given any run, When finished, Then `.gitignore` is byte-identical.
- **Verification:** `npx vitest run src/core/git`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 4 files, ~200 lines.

## S-28: Work item from Jira text, with branch and worktree
- **Outcome (1 sentence):** "New Work Item from Ticket Text" reads the ticket from the clipboard, detects key and title, saves it as `context/ticket.md`, suggests `feature/<KEY>-<slug>`, and optionally creates that branch and a git worktree under `agentdesk.worktreeRoot`, which new sessions then use as `cwd`.
- **Why now / depends on:** Section 7.1. Depends on S-27 and, cross-lane, S-06.
- **Files (estimated, with path):** `src/core/workflow/ticketParser.ts`, `src/core/workflow/ticketParser.test.ts`, `src/core/workflow/branchName.ts`, `src/core/workflow/branchName.test.ts`, `src/core/git/branchOps.ts`, `src/core/git/branchOps.test.ts`, `src/core/git/worktreeOps.ts`, `src/core/git/worktreeOps.test.ts`, `src/core/git/gitGuard.ts`, `src/core/vault/itemRepo.ts`, `src/ui/features/ticketItems.ts`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given clipboard text "SHOP-482 Checkout discount codes\nAs a customer…", When the command runs and is confirmed, Then key, title and `context/ticket.md` are set; without a key the title is asked for.
  2. Given a title with umlauts and punctuation, When the branch is suggested, Then it is a valid git ref ≤ 60 characters.
  3. Given "Create branch", When confirmed, Then the branch exists from HEAD without checkout; an existing branch is linked instead.
  4. Given "Create worktree", When confirmed, Then `C:\AgentDeskWorktrees\shop-backend\SHOP-482-…` exists and `item.md` stores it.
  5. Given `worktreeRoot` inside the vault, When creating, Then it is refused; a path near the Windows 260-character limit gives a clear error suggesting `core.longpaths`.
- **Verification:** `npx vitest run src/core/workflow src/core/git`; `npm run check`.
- **Risk:** med — Windows long paths, branch already checked out elsewhere.
- **Self-check:** no — 12 files, ~1,000 lines.

## S-29: Active work item follows the current branch
- **Outcome (1 sentence):** When a workspace repo checks out a branch that matches a work item's branch or key, that item becomes active within 2 s, and a branch with an unknown key offers "Create work item SHOP-500?".
- **Why now / depends on:** Section 7.2. Depends on S-28 and, cross-lane, S-09.
- **Files (estimated, with path):** `src/core/workflow/branchMatcher.ts`, `src/core/workflow/branchMatcher.test.ts`, `src/ui/git/gitExtensionWatcher.ts`, `src/ui/features/branchDetection.ts`, `src/ui/features/statusBar.ts`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `feature/SHOP-482-x` checked out, When the repo state changes, Then SHOP-482 is active within 2 s; an exact branch match beats a key match.
  2. Given the built-in git extension disabled, When activating, Then detection is silently off.
  3. Given a manual active choice, When the branch hasn't changed, Then it stays.
  4. Given `feature/SHOP-500-refunds` and no SHOP-500, When checked out, Then one notification offers to create it, prefilled; "Don't ask for this branch" suppresses it.
- **Verification:** `npx vitest run src/core/workflow/branchMatcher.test.ts`; `npm run check`.
- **Risk:** med — `vscode.git` timing in multi-root workspaces.
- **Self-check:** no — 6 files, ~450 lines, 1 integration (`vscode.git`).

## S-30: Quick switcher
- **Outcome (1 sentence):** Ctrl+Alt+P lists active work items across projects by fuzzy match; picking one opens its worktree or repo folder (or checks out its branch after confirming a dirty tree) and then its last session, in a new window whenever the current one has a running session.
- **Why now / depends on:** Section 7.3. Opening a folder in the same window restarts the extension host and would end running sessions, hence the new-window rule. Depends on S-29 and, cross-lane, S-19 and S-21 (session status).
- **Files (estimated, with path):** `src/core/workflow/switchTarget.ts`, `src/core/workflow/switchTarget.test.ts`, `src/core/git/branchOps.ts`, `src/core/git/branchOps.test.ts`, `src/ui/switcher/quickSwitcher.ts`, `src/ui/switcher/pendingOpen.ts`, `src/ui/features/switcher.ts`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given "disc", When typing, Then SHOP-482 is listed first with its project icon.
  2. Given a worktree, When picked, Then that folder opens; after the window reloads, the last session opens.
  3. Given the folder is already open, When picked, Then the session opens without a reload.
  4. Given a branch but no worktree and a clean tree, When picked, Then the branch is checked out; with uncommitted changes a modal asks first (no automatic stash); a failed checkout shows git's message.
  5. Given a running or needs-input session in this window, When an item in another folder is picked, Then that folder opens in a new window, the session keeps running, and the new window opens the item's last session.
- **Verification:** `npx vitest run src/core/workflow src/core/git`; `npm run check`.
- **Risk:** med — state handoff across window reloads; touches the working tree.
- **Self-check:** no — 8 files, ~650 lines.

## S-31: Full-text search of sessions
- **Outcome (1 sentence):** `AgentDesk: Search` (Ctrl+Alt+F) queries an on-disk SQLite FTS5 index of session titles and transcript turns (tool output included), maintained in a worker thread, and opens the chosen session.
- **Why now / depends on:** Section 6; performance rules 4–5. Step 1: check whether `node:sqlite` with FTS5 loads in the extension host of the minimum VS Code version; use it if so, otherwise pick a WASM build. The index lock reuses `sharedLock.ts` from S-03. Depends on S-30 (lane order) and, cross-lane, S-19.
- **Files (estimated, with path):** `src/core/index/searchIndex.ts`, `src/core/index/ftsStore.ts`, `src/core/index/ftsStore.test.ts`, `src/core/index/indexDocuments.ts`, `src/core/index/indexDocuments.test.ts`, `src/core/index/indexWorker.ts`, `esbuild.mjs`, `src/ui/search/searchQuickPick.ts`, `src/ui/features/search.ts`, `package.json`
- **Migration:** yes — index database schema v1 in global storage.
- **Acceptance criteria:**
  1. Given a session mentioning "rounding", When typing "roundin", Then it appears.
  2. Given two equal matches, When ranked, Then the more recently updated comes first.
  3. Given a word only in a tool result, When searched, Then the session is found.
  4. Given the first build running, When searching, Then the QuickPick shows "Indexing… n of m" with partial results and other commands stay responsive.
  5. Given a result, When selected, Then the session opens.
  6. Given two windows open, When both start, Then one holds the index lock and writes; the other queries read-only and takes over within 30 s of the first closing.
- **Verification:** `npx vitest run src/core/index`; `npm run check`.
- **Risk:** med/high — whether `node:sqlite` is usable is unverified; otherwise choosing a WASM SQLite build with FTS5 and file storage and bundling the `.wasm` for a worker; Windows file locking; reading the index while another window writes it.
- **Self-check:** no — 10 files, ~900 lines, 1 integration (SQLite).

## S-32: Incremental index, items, context files and fuzzy names
- **Outcome (1 sentence):** The index updates only changed files from the watcher and also covers work items (title, notes, labels, key, branch) and context md/txt files, with an in-memory name index adding typo-tolerant matches.
- **Why now / depends on:** Section 6 "index everything", "incrementally", "fuzzy". Depends on S-31.
- **Files (estimated, with path):** `src/core/index/indexManifest.ts`, `src/core/index/indexManifest.test.ts`, `src/core/index/indexUpdater.ts`, `src/core/index/indexUpdater.test.ts`, `src/core/index/indexDocuments.ts`, `src/core/index/indexDocuments.test.ts`, `src/core/index/ftsStore.ts`, `src/core/index/nameIndex.ts`, `src/core/index/nameIndex.test.ts`, `src/core/index/searchIndex.ts`, `src/core/index/indexWorker.ts`, `src/ui/search/searchQuickPick.ts`, `package.json`
- **Migration:** yes — index schema v2 (manifest, item and context tables).
- **Acceptance criteria:**
  1. Given an unchanged vault, When starting, Then the worker only stats files.
  2. Given a hand-edited session, When saved, Then the new text is searchable within 2 s; a folder moved to the archive keeps its rows without re-reading content.
  3. Given label "backend" or "voucher stacking" in `context/ticket.md`, When searched, Then the item / file appears in its own group; a context hit opens the file.
  4. Given "discout", When typing, Then "Checkout discount codes" is found; name and full-text hits merge without duplicates.
  5. Given a corrupt or newer-schema database, When opened, Then it is rebuilt in the background; "Rebuild Search Index" does the same on demand.
- **Verification:** `npx vitest run src/core/index`; `npm run check`.
- **Risk:** med — watcher event storms during large moves.
- **Self-check:** no — 13 files, ~1,100 lines, 1 migration.

## S-33: PDF text in search
- **Outcome (1 sentence):** Text extracted from PDFs in `context/` with `pdfjs-dist`, inside the index worker, is indexed and cached per file, so a phrase from a PDF ticket finds its work item.
- **Why now / depends on:** Section 6. Depends on S-32.
- **Files (estimated, with path):** `src/core/index/pdfText.ts`, `src/core/index/pdfText.test.ts`, `test/fixtures/sample.pdf`, `src/core/index/indexDocuments.ts`, `esbuild.mjs`, `package.json`
- **Migration:** yes — index schema v3 (PDF extraction cache).
- **Acceptance criteria:**
  1. Given `spec.pdf` containing "minimum order value", When indexed, Then the phrase finds it.
  2. Given a scanned PDF without text, When indexed, Then it is listed by name only and nothing fails.
  3. Given a 200-page PDF, When indexed, Then extraction is time-boxed and never blocks the extension host.
  4. Given an unchanged PDF, When reindexing, Then cached text is reused.
- **Verification:** `npx vitest run src/core/index/pdfText.test.ts`; `npm run check`.
- **Risk:** high — pdfjs bundling under esbuild in a Node worker.
- **Self-check:** no — 6 files, ~350 lines, 1 integration.

## S-34: Search filters, tree filter and jump to match
- **Outcome (1 sentence):** Search understands `project:`, `label:`, `phase:`, `provider:`, `in:archive`, `before:`/`after:` and ticket keys in the QuickPick and a tree-view filter, and opening a transcript hit scrolls to the matching turn.
- **Why now / depends on:** Section 6. Depends on S-32.
- **Files (estimated, with path):** `src/core/index/queryParser.ts`, `src/core/index/queryParser.test.ts`, `src/core/index/searchIndex.ts`, `src/ui/search/searchQuickPick.ts`, `src/ui/tree/treeFilter.ts`, `src/ui/tree/agentDeskTree.ts`, `src/ui/chat/chatController.ts`, `src/shared/protocol/chat.ts`, `webview-ui/src/chat/ChatApp.tsx`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `project:shop label:backend rounding`, When searched, Then only matching Shop Backend items/sessions return.
  2. Given `before:2026-10-01`, `SHOP-482`, `phase:"In Review"` or unknown `foo:bar`, When parsed, Then dates, keys and quotes work and unknown filters are text.
  3. Given `in:archive`, When searched, Then only archived content returns; without it, archived content ranks lower.
  4. Given the tree filter "SHOP-482", When applied, Then only that item's path and sessions show, with a clear action.
  5. Given a hit in turn 14, When opened, Then turn 14 is scrolled into view and highlighted.
- **Verification:** `npx vitest run src/core/index/queryParser.test.ts`; `npm run check`.
- **Risk:** low.
- **Self-check:** no — 10 files, ~700 lines, 1 crossing.

---

# Lane D — Providers

## S-35: Copilot SDK provider with fallback
- **Outcome (1 sentence):** When the Copilot CLI/SDK is installed and authenticated, sessions stream replies through `@github/copilot-sdk`; otherwise they fall back to `vscode.lm`, and the chat header shows which one runs.
- **Why now / depends on:** The spec's primary provider, added once chat is stable. Starts from the S-00 notes; re-check the installed package's types if the version has changed since. Depends, cross-lane, on S-19.
- **Files (estimated, with path):** `src/providers/copilotSdk/copilotSdkProvider.ts`, `src/providers/copilotSdk/eventMapper.ts`, `src/providers/copilotSdk/eventMapper.test.ts`, `src/providers/registry.ts`, `esbuild.mjs`, `package.json`, `webview-ui/src/chat/ChatHeader.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given the CLI installed and logged in, When a session starts, Then `provider: copilot` streams via the SDK.
  2. Given the CLI missing or not logged in, When checking, Then it falls back within 3 s and the header says "Copilot (VS Code LM)", with the login command for the second case.
  3. Given Stop, When clicked, Then the SDK turn aborts.
  4. Given deactivation, When disposed, Then no Copilot CLI child process remains on Windows.
  5. Given Claude models enabled for the Copilot plan, When the model picker opens in an SDK session, Then they are listed and one of them answers a message.
- **Verification:** `npx vitest run src/providers/copilotSdk`; manual run; `npm run check`.
- **Risk:** high — preview SDK, process lifecycle.
- **Self-check:** no — 7 files, ~600 lines, 1 integration.

## S-36: Copilot SDK tools, permissions, files touched and resume
- **Outcome (1 sentence):** The SDK's tool, permission and file-edit events feed AgentDesk's tool entries, permission prompts (with vault-leak flag) and files touched (pre-edit snapshot when the SDK reports a write beforehand, otherwise the per-turn `git status` check from S-24 with a `git HEAD` baseline), and reopening a session resumes the SDK's own session.
- **Why now / depends on:** Parity with the `vscode.lm` agent. Depends on S-35 and, cross-lane, S-22–S-24.
- **Files (estimated, with path):** `src/providers/copilotSdk/eventMapper.ts`, `src/providers/copilotSdk/eventMapper.test.ts`, `src/providers/copilotSdk/copilotSdkProvider.ts`, `src/providers/copilotSdk/resume.test.ts`, `src/core/git/headBaseline.ts`, `src/core/git/headBaseline.test.ts`, `src/core/session/snapshotStore.ts`, `src/core/session/sessionFile.ts`, `src/ui/diff/snapshotContentProvider.ts`, `src/ui/chat/chatController.ts`
- **Migration:** yes — session `providerSessionId`.
- **Acceptance criteria:**
  1. Given a write request, When it arrives, Then the inline prompt shows and the write happens only after Approve; a vault-targeting write, or a shell command that names a vault path, is flagged and never auto-approved.
  2. Given a write reported beforehand, When done, Then it has a pre-edit snapshot; one reported afterwards, or made through a shell command, is picked up by the per-turn check and diffs against `git HEAD`, labelled as such.
  3. Given the agent runs a shell command that copies `context/ticket.md` into the repo, When the turn ends, Then the vault-copy notice from S-24 appears.
  4. Given a session with `providerSessionId`, When reopened, Then the SDK resumes it; if unknown, the transcript is replayed with a notice.
- **Verification:** `npx vitest run src/providers/copilotSdk src/core/git`; manual run; `npm run check`.
- **Risk:** high — preview event model; after-the-fact writes can be flagged but not blocked.
- **Self-check:** no — 10 files, ~800 lines, 1 migration.

## S-37: Claude Code provider (Anthropic billing) with billing badge
- **Outcome (1 sentence):** With a user-installed, logged-in, recent-enough `claude` CLI, "Claude Code (Anthropic)" sessions stream replies via the Claude Agent SDK, and every session records and shows its billing route ("Billed: Anthropic" / "Billed: Copilot plan").
- **Why now / depends on:** Section 4.2, plus the billing badge, so it is always visible which plan a session uses. Starts from the S-00 notes; re-check the SDK's types if the version has changed since. Depends on S-35.
- **Files (estimated, with path):** `src/providers/claude/claudeProvider.ts`, `src/providers/claude/claudeEventMapper.ts`, `src/providers/claude/claudeEventMapper.test.ts`, `src/providers/claude/availability.ts`, `src/providers/claude/availability.test.ts`, `src/providers/registry.ts`, `src/providers/types.ts`, `src/core/session/sessionFile.ts`, `src/core/session/sessionFile.test.ts`, `webview-ui/src/chat/ChatHeader.tsx`, `src/ui/tree/nodes/sessionNode.ts`, `esbuild.mjs`, `.vscodeignore`, `package.json`
- **Migration:** yes — session `billing`.
- **Acceptance criteria:**
  1. Given `claude` on PATH and logged in, When a session starts, Then text streams and `provider: claude-code`, `billing: anthropic` are recorded.
  2. Given no CLI, not logged in, or below the SDK's minimum version, When providers are listed, Then this option is absent and the output channel says why.
  3. Given the `.vsix`, When inspected, Then it doesn't contain the SDK's bundled CLI.
  4. Given any session, When the header renders, Then its billing badge shows; older files get it inferred from the provider, marked "(inferred)".
  5. Given Stop or deactivation, When triggered, Then the query aborts and no `claude` process remains.
- **Verification:** `npx vitest run src/providers/claude src/core/session`; manual run; `npm run check`.
- **Risk:** med/high — SDK/CLI version coupling, login probing.
- **Self-check:** no — 14 files, ~900 lines, 1 integration, 1 crossing, 1 migration.

## S-38: Claude Code tools, permissions, files touched and resume
- **Outcome (1 sentence):** Claude Code's tool calls and `canUseTool` requests feed AgentDesk's tool entries, permission prompts (with vault-leak flag) and files touched, with `context/` as an additional directory, and sessions resume via the SDK's resume option.
- **Why now / depends on:** Parity with the other providers. Depends on S-37 and S-36.
- **Files (estimated, with path):** `src/providers/claude/claudeProvider.ts`, `src/providers/claude/claudeEventMapper.ts`, `src/providers/claude/claudeEventMapper.test.ts`, `src/providers/claude/resume.test.ts`, `src/core/session/snapshotStore.ts`, `src/ui/chat/chatController.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given an edit request, When `canUseTool` fires, Then the inline prompt shows and the edit runs only after Approve, with a pre-edit snapshot.
  2. Given a read of `context/ticket.md`, When requested, Then it is allowed.
  3. Given a write into the vault or a shell command that names a vault path, When requested, Then it is flagged and never auto-approved; a vault file copied through the shell anyway gets the vault-copy notice from S-24 at turn end.
  4. Given a stored `providerSessionId`, When reopened, Then the SDK resumes it; if unknown, the transcript replays; a changed `cwd` warns.
- **Verification:** `npx vitest run src/providers/claude`; manual run; `npm run check`.
- **Risk:** med/high.
- **Self-check:** no — 6 files, ~500 lines.

## S-42: Open a work item in VS Code's built-in Claude agent
- **Outcome (1 sentence):** "Open in VS Code Claude Agent" starts a session in VS Code's built-in Claude agent seeded with the item's context and records a linked external stub session without a transcript.
- **Why now / depends on:** The officially supported Copilot-billed escape hatch. Runs right after S-38; S-39–S-41 are parked. Depends on S-37 and, cross-lane, S-20.
- **Files (estimated, with path):** `src/ui/features/externalAgent.ts`, `src/core/session/sessionFile.ts`, `src/core/session/sessionFile.test.ts`, `src/ui/tree/nodes/sessionNode.ts`, `package.json`
- **Migration:** yes — session `kind: external`.
- **Acceptance criteria:**
  1. Given the Copilot Chat Claude agent enabled, When the command runs, Then it opens with the item's context as first prompt (or the context is on the clipboard and the agent view is open, with a notice).
  2. Given the agent isn't available, When the menu renders, Then the command is hidden.
  3. Given it ran, When the tree refreshes, Then an "external" session node says where the transcript lives.
- **Verification:** `npx vitest run src/core/session`; manual check; `npm run check`.
- **Risk:** med — unverified command IDs.
- **Self-check:** no — 5 files, ~200 lines.

---

# Parked until after v1

S-39–S-41 are not part of v1 and no lane schedules them. They are kept here unchanged so they can be picked up later. Two things must be true first:

- Your org has confirmed the terms: driving a third-party agent harness through `vscode.lm` under GitHub's Copilot terms, and the Claude Agent SDK's license without an Anthropic account.
- Using v1 shows that a Copilot SDK session with a Claude model (S-35/S-36) plus the built-in Claude agent (S-42) isn't enough.

Cost to weigh then: three high-risk slices, and every tool step is one Copilot request.

## S-39: Claude Code on Copilot — proxy chat with fail-closed billing guard
- **Outcome (1 sentence):** "Claude Code (Copilot plan)" sessions run the Claude Agent SDK against a loopback proxy that answers Anthropic `POST /v1/messages` streams with a Claude-family Copilot model via `vscode.lm`, and refuse to run unless every model call demonstrably goes through that proxy.
- **Why now / depends on:** Third mode, thinnest proof plus its non-negotiable guard. Depends on S-38.
- **Files (estimated, with path):** `src/core/proxy/anthropicMessages.ts`, `src/core/proxy/anthropicMessages.test.ts`, `src/core/proxy/sseEncoder.ts`, `src/core/proxy/sseEncoder.test.ts`, `src/core/billing/envSanitizer.ts`, `src/core/billing/envSanitizer.test.ts`, `src/core/billing/routeCanary.ts`, `src/core/billing/routeCanary.test.ts`, `src/providers/claudeCopilot/lmProxyServer.ts`, `src/providers/claudeCopilot/claudeCopilotProvider.ts`, `src/providers/claudeCopilot/proxyConformance.test.ts`, `src/providers/registry.ts`, `package.json`
- **Migration:** no
- **Acceptance criteria:**
  1. Given a `claude` CLI, a GitHub sign-in with Copilot, a Claude model enabled and no Anthropic login, When a session starts, Then replies stream and the header shows "Billed: Copilot plan".
  2. Given a request without the per-session token or from a non-loopback address, When it reaches the proxy, Then it is rejected.
  3. Given the official Anthropic TypeScript SDK pointed at the proxy in tests, When it streams, Then it parses every event.
  4. Given `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, another base URL or Bedrock/Vertex flags in env or `~/.claude/settings.json`, When the CLI is spawned, Then none take effect (env scrubbed, no filesystem settings) and non-essential traffic (telemetry, error reports, auto-update) is disabled.
  5. Given a turn with output but no proxy request, When the canary checks, Then the session aborts with "Model call bypassed the Copilot route".
  6. Given no Claude model enabled by policy, When providers are listed, Then the mode is disabled with that reason.
- **Verification:** `npx vitest run src/core/proxy src/core/billing src/providers/claudeCopilot`; manual run with an Anthropic key in the env; `npm run check`.
- **Risk:** high — first harness run over a translated API; the guard must match the installed CLI's env and settings names.
- **Self-check:** no — 13 files, ~1,300 lines.

## S-40: Proxy tool use and request shaping
- **Outcome (1 sentence):** The proxy maps Anthropic tool calls and results to `vscode.lm` tool calling and adapts what `vscode.lm` lacks (system prompt, thinking, cache control, token counting, over-long prompts), so Claude Code runs full agent loops, compaction and retries in Copilot mode.
- **Why now / depends on:** Without tools there's no agent. Depends on S-39.
- **Files (estimated, with path):** `src/core/proxy/anthropicMessages.ts`, `src/core/proxy/anthropicMessages.test.ts`, `src/core/proxy/toolSchema.ts`, `src/core/proxy/toolSchema.test.ts`, `src/core/proxy/requestShaper.ts`, `src/core/proxy/requestShaper.test.ts`, `src/core/proxy/sseEncoder.ts`, `src/core/proxy/sseEncoder.test.ts`, `src/providers/claudeCopilot/lmProxyServer.ts`, `src/providers/claudeCopilot/claudeCopilotProvider.ts`
- **Migration:** no
- **Acceptance criteria:**
  1. Given a read tool call, When it round-trips, Then the answer uses the file; an edit goes through AgentDesk's prompt and lands in `filesTouched`.
  2. Given two parallel tool calls, When mapped, Then both IDs and results go back in order; `is_error` results arrive as errors.
  3. Given schema keys the LM API rejects, When registered, Then they are stripped and logged.
  4. Given `system`, `thinking` or `cache_control`, When forwarded, Then system goes in the supported form and the rest is dropped and logged once.
  5. Given `count_tokens` or input over `maxInputTokens`, When received, Then the proxy answers from `countTokens` or returns "prompt is too long" so Claude Code compacts.
- **Verification:** `npx vitest run src/core/proxy`; manual long agent run; `npm run check`.
- **Risk:** high — semantic gaps between the two tool-calling models; smaller Copilot context windows.
- **Self-check:** no — 10 files, ~1,000 lines.

## S-41: Copilot errors and policy-limited Claude models
- **Outcome (1 sentence):** Copilot-side failures reach Claude Code as the matching Anthropic errors with plain-language chat messages, and the model picker offers only Claude models the org's Copilot policy enables, with Claude Code's aliases mapped onto them.
- **Why now / depends on:** The policy requirement and readable failures. Depends on S-40.
- **Files (estimated, with path):** `src/core/proxy/errorMap.ts`, `src/core/proxy/errorMap.test.ts`, `src/core/proxy/modelMap.ts`, `src/core/proxy/modelMap.test.ts`, `src/providers/claudeCopilot/lmProxyServer.ts`, `src/providers/claudeCopilot/claudeCopilotProvider.ts`, `src/ui/chat/chatController.ts`, `webview-ui/src/chat/ChatApp.tsx`
- **Migration:** no
- **Acceptance criteria:**
  1. Given a Copilot rate limit, When it happens, Then Claude Code gets a 429 and retries.
  2. Given exhausted premium requests, When it happens, Then the error is non-retryable and the chat says so.
  3. Given a model disabled by policy mid-session or declined consent, When the next request fails, Then the chat names the cause.
  4. Given Sonnet and Opus 5.5 plus GPT models enabled, When the picker opens, Then only the two Claude models are listed; the background "small fast" model maps to the cheapest enabled Claude model.
  5. Given an unknown model ID, When requested, Then the proxy returns `not_found_error` and forwards nothing.
- **Verification:** `npx vitest run src/core/proxy`; `npm run check`.
- **Risk:** med — exact `vscode.lm` error codes for quota and policy.
- **Self-check:** no — 8 files, ~600 lines, 1 crossing.

---

# Finish

## S-43: README, setup guide and marketplace-ready packaging
- **Outcome (1 sentence):** The README documents setup (Copilot CLI/SDK auth, the `vscode.lm` fallback, Claude Code with Anthropic or Copilot billing), all settings, keybindings, the vault layout and safety rules, and `vsce package` runs without warnings.
- **Why now / depends on:** Section 9. Depends on all lanes.
- **Files (estimated, with path):** `README.md`, `CHANGELOG.md`, `LICENSE`, `package.json`, `media/icon.png`, `docs/screenshots/.gitkeep`, `scripts/check-readme.mjs`
- **Migration:** no
- **Acceptance criteria:**
  1. Given `vsce package`, When run, Then no warnings.
  2. Given `package.json` `contributes`, When compared by the script, Then every setting, command and keybinding is documented.
  3. Given the dependency tree, When audited, Then no telemetry package is included.
- **Verification:** `node scripts/check-readme.mjs`; full `npm run ci`.
- **Risk:** low.
- **Self-check:** no — 7 files, ~400 lines.

---

## Later: performance stage (backlog, not sliced yet)

- Fixture-vault generator for the 1-year volume, plus an on-demand benchmark (`npm run bench`) — never part of `check` or `ci`.
- Persistent catalog cache, so startup doesn't re-read front-matter of 10,000 sessions.
- Virtualized chat message list and paged transcript loading.
- Virtualized board columns and paged "show archived".
- Retention policy for pre-edit snapshots.
- Startup and memory profile of the extension host, the index worker and each webview.

## Slices whose scope I'm unsure about

- **S-19 and S-22** are the largest (12–13 files, ~1,300 lines). If one runs long, split along its acceptance criteria (e.g. S-19: auto-title and move into a follow-up).
- **S-08**: label rename across items is a multi-file write without a transaction.
- **S-11** shows the live dot only once S-21 (lane B) is merged.
- **S-15** archives sessions; that part needs S-19 merged first.
- **S-20** assumes a project without a repo can't start a session.
- **S-24**: the vault-match rule (same content, or ≥ 10 identical lines) is my guess. The per-turn `git status` check reports a shell copy after it happened; it can't prevent it.
- **S-03 / S-21 / S-31**: the heartbeat (10 s) and stale (30 s) times for the status and lock files are my guess.
- **S-00 / S-35**: that the Copilot CLI offers Claude models on your plan is an assumption until S-00 has run.
- **S-28** reads the Jira text from the clipboard, because VS Code input boxes are single-line.
- **S-30** crosses a window reload ("open folder") via a pending-open handoff.
- **S-26** only covers the explicit "Wrap Up"; closing a panel doesn't trigger a summary.
- **S-36 / S-38**: writes an SDK reports only afterwards can be flagged but not blocked.
- **S-40** (parked): what `vscode.lm` can't carry is only partly known until real traffic.
- **S-42** depends on unverified command IDs of VS Code's Claude agent.
- **Terms (S-39–S-41, parked)**: whether driving a third-party agent harness through `vscode.lm` fits GitHub's Copilot terms, and how the Claude Agent SDK's license applies without an Anthropic account, is for your org to confirm. It decides whether those slices ship, not how they're sliced.

## The 3 highest-risk slices, and what you need to decide first

1. **S-35 / S-36 — Copilot SDK.** Preview SDK. S-00 shows its real event stream before anything is built on it. *Decided:* `git HEAD` diff fallback. *Open:* exact version pin at implementation time (my default).
2. **S-31 — Full-text search on SQLite.** Either `node:sqlite` works with FTS5 in the extension host (unverified), or a WASM library must ship FTS5 and file-backed storage and run in a worker. Either way a second window must be able to read while the first writes. *Decide nothing now;* if neither fits, the fallback is MiniSearch in the worker with a smaller indexed corpus, and I'll ask before switching.
3. **S-21 — live status across windows.** New in v3 and not in the original spec: status files with heartbeats in global storage. *Decide nothing now;* if file watching in global storage proves unreliable on Windows, the fallback is polling that folder every 2 s.

Parked, so no decision is needed before v1: **S-39 / S-40 — Claude Code over the Copilot proxy.** Before picking them up, confirm the terms with your org and decide whether sessions should warn after N premium requests.
