# Build "AgentDesk" — a VS Code extension for managing AI chats across projects, branches and work items

You are building a VS Code extension from scratch in this (empty) repository. Read this whole document first, then **produce an implementation plan (phases, files, data model, open questions) and wait for my approval before writing code.** Work phase by phase; at the end of each phase, run the build and tests, summarize what works, and stop for review.

## 1. What this is

I'm a senior developer working on several projects and several branches/tickets at the same time, with many AI chat sessions. I lose track of which chat belongs to what, and my working context (Jira tickets, PDFs, notes) is scattered.

AgentDesk is a **simple** organizer inside VS Code:
- AI chat sessions powered by **GitHub Copilot** (primary) and optionally **Claude Code**.
- Chats are grouped under **work items** (a feature/ticket/bug), which belong to **projects**.
- A **kanban board** of work items by phase.
- **Labels, colors, icons**, an **archive**, and **search** good enough that I never lose an old chat.
- A **context vault** on disk, *outside* any git repo, holding everything important for a work item (ticket text, PDFs, notes) so it can be fed to the agent and can **never** be pushed to GitHub by accident.

Inspiration: Nimbalyst (session kanban, workstreams, markdown storage). But Nimbalyst is too complex for me. **Simplicity beats features.** If something adds clicks or concepts, leave it out or hide it behind a setting.

### Non-goals (do NOT build)
Custom file editors, diagram/Excalidraw tools, CSV editors, mockup tools, mobile app, cloud sync, team or multi-user features, our own LLM hosting.

## 2. Core concepts (keep exactly these four)

| Concept | What it is | Key fields |
|---|---|---|
| **Project** | A codebase I work on | name, icon (codicon or emoji), color, one or more repo paths, default provider |
| **Work item** | A feature/ticket/bug, e.g. `SHOP-482 Checkout discount codes` | key (optional Jira key), title, project, phase, labels, branch, optional worktree path, vault folder, pinned context files, created/updated, archived flag |
| **Session** | One AI chat | id, title, work item, provider (copilot / claude-code), status, transcript, files touched, summary, created/updated, archived flag |
| **Label** | Free tag with a color | name, color |

**Phases** (configurable, these are the defaults): `New → Analysis → Implementation → Review → Bugfix → Done`. Each phase has a color and icon.

**Session status** (automatic, separate from phase): `idle`, `running`, `needs-input` (agent asked a question or awaits permission), `error`, `done`.

A session with no work item goes into an **Inbox** for quick chats, and can be moved later.

## 3. Storage: the vault (source of truth)

- One root folder, configurable via `agentdesk.vaultPath`; default `~/AgentDeskVault`.
- **Hard rule:** the vault must not be inside any git working tree. On startup and whenever the setting changes, check with `git rev-parse --is-inside-work-tree` from the vault path (and check it isn't under any project repo path). If it is, show a blocking error and refuse to write until it's fixed.
- Layout (all human-readable, so I can browse it in Explorer and edit by hand):

```
~/AgentDeskVault/
  agentdesk.json                      # projects, labels, phases, settings snapshot
  projects/
    shop-backend/
      project.md                   # front-matter: name, icon, color, repos
      items/
        SHOP-482-checkout-discounts/
          item.md                  # front-matter: phase, labels, branch, worktree, pinned…; body = my notes
          context/                 # MY stuff: ticket.md, PDFs, screenshots, notes — dropped in freely
          sessions/
            2026-11-28-0915-analyse-discount-rules.md   # front-matter + full transcript
          handoff.md               # auto-generated "where I left off" summary
  inbox/sessions/…
  archive/…                        # archived items/sessions moved here, still indexed
```

- Files are markdown with YAML front-matter. The search index (below) is a cache that can always be rebuilt from the vault.
- Watch the vault with a file watcher so manual edits and dropped-in files show up immediately.

## 4. AI providers

Create a small provider interface so the UI doesn't care which backend runs:

```ts
interface AgentProvider {
  id: 'copilot' | 'claude-code';
  isAvailable(): Promise<boolean>;
  startSession(opts: { cwd: string; extraReadDirs: string[]; systemContext: string; model?: string }): Promise<AgentSession>;
  resumeSession(sessionId: string): Promise<AgentSession>;
}
// AgentSession: send(message), stream of events (text delta, tool call, file edit, permission request, done, error), abort()
```

1. **Copilot (primary):** use the **GitHub Copilot SDK** (`@github/copilot-sdk`, it drives the Copilot CLI agent runtime). It's in preview, so **check the current README/docs and the installed package's types before coding against it; don't guess the API.** If the SDK/CLI isn't available, fall back to the **VS Code Language Model API** (`vscode.lm.selectChatModels({ vendor: 'copilot' })`) with a minimal agent loop: read file, list files, search, propose edit (applied via WorkspaceEdit after my approval).
2. **Claude Code (optional):** use the **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`). Again, verify the current API from the docs/types. Only enabled if installed and authenticated; otherwise the option is hidden, not broken.

For both:
- `cwd` = the work item's worktree, or else the project repo.
- The work item's vault `context/` folder is passed as an **extra readable directory** plus a generated system context: work item title/key/phase, `item.md` notes, the list of context files, pinned files' contents, and `handoff.md`.
- Show permission requests in the chat UI (approve / deny / always for this session). Record every file the agent edits as "files touched".
- Model picker per session; default per project.

## 5. UI

### 5.1 Activity bar view "AgentDesk" (TreeView)
```
▸ 📌 Today              (running, needs-input, recently updated)
▸ 📥 Inbox
▾ 🛒 Shop Backend       (project color as icon tint)
   ▾ SHOP-482 Checkout discounts   [Implementation] 🏷 backend
       💬 Analyse discount rules         ● running
       💬 Fix rounding bug               ? needs input
   ▸ SHOP-490 …
▸ 🧾 Invoice Service
▸ 🗄 Archive
```
Context menus: new session, rename, move to work item, change phase, labels, archive/unarchive, open vault folder, reveal files touched. Badges for `needs-input` counts.

### 5.2 Kanban board (WebviewPanel, React + a light DnD library)
- Columns = phases. Cards = work items, showing project icon/color stripe, key, title, labels, branch, session count, and a live dot if any session is running or needs input.
- Drag a card to change phase (writes `item.md`).
- Filter bar: project, label, provider, free text. Toggle "show Done", "show archived".
- Click a card → work item detail panel: notes, context files (drag & drop files here to copy them into `context/`), sessions list, files touched across all sessions, branch/worktree, handoff.

### 5.3 Chat panel (Webview)
Streaming markdown, code blocks with copy/insert, collapsible tool calls, inline permission prompts, "files touched" chips that open `vscode.diff`. A header shows project icon + color, work item, phase, provider/model. Input box with `@file` and `#context` mentions (attach any vault context file).

### 5.4 Status bar
`$(icon) Shop Backend › SHOP-482 · Implementation` in the project color. Click → quick switcher.

### 5.5 Theming
Webviews use VS Code theme CSS variables. Project colors appear only as accents (stripes, dots, icon tints). **Never write to `.vscode/settings.json` in a repo** (that would leak into git).

## 6. Search (important)

- Index **everything**: session transcripts, titles, summaries, item notes, labels, ticket keys, branch names, and text from `context/` files (md/txt; PDFs via `pdfjs-dist` text extraction).
- Use a pure-JS full-text engine (e.g. **MiniSearch**, which avoids native modules in the extension host), persisted to the extension's global storage and updated incrementally from the file watcher.
- Command `AgentDesk: Search` (Ctrl+Alt+F) opens a QuickPick with live results grouped by type. It supports filter syntax: `project:shop label:backend phase:review provider:claude in:archive before:2026-10-01 SHOP-482`. Selecting a result opens the session scrolled to the match.
- Also a search box in the kanban webview and tree view.
- Fuzzy matching and prefix search; results ranked by relevance and recency.

## 7. Workflow features (the "never lose track" layer)

1. **New work item from Jira text:** command `AgentDesk: New Work Item`. I paste the ticket text or just a key plus title. It detects the key (`[A-Z]+-\d+`), creates the folder, saves the paste as `context/ticket.md`, suggests a branch name (`feature/SHOP-482-checkout-discounts`), and optionally creates the branch and/or a git worktree.
2. **Branch auto-detection:** when the current branch in a workspace repo contains a work item key or matches a work item's branch, make that work item "active" (status bar, default for new sessions). If a new branch has a key but no work item exists, offer to create one.
3. **Quick switcher** (Ctrl+Alt+P): fuzzy list of active work items across all projects. Picking one opens its worktree/repo folder (or checks out its branch, with confirmation if the tree is dirty) and opens its board card/last session.
4. **Handoff notes:** when I close a session or click "Wrap up", ask the provider for a short summary (what was done, open questions, next steps). Save it to the session front-matter and update the item's `handoff.md`. New sessions in that item get it as context automatically. Resuming after two weeks takes one click.
5. **Today view:** running, needs-input, and items touched in the last 3 days. Also "stale" items (in Implementation/Review with no activity for 7+ days).
6. **Notifications:** VS Code notification when a session finishes or needs input, with "Open" action. Can be turned off per project.
7. **Auto-archive:** items in Done for N days (setting, default 14) move to the archive. They stay fully searchable and can be restored with one click.
8. **Auto-titles:** sessions get a short title from the first exchange (renamable).
9. **Pinned context:** pin vault or repo files to a work item; they're injected into every new session for that item.
10. **Phase suggestions (lightweight):** when all sessions are idle and files were edited, the card shows a subtle "move to Review?" hint. Never move automatically.

## 8. Safety: vault content must never reach GitHub

- The vault-outside-git check (section 3) is the main guarantee.
- The agent may *read* vault context but must not copy vault files into the repo without explicit approval; flag any agent file write whose path is in the vault or whose content matches a vault file.
- If the user adds a repo-local "context" folder anyway (setting `agentdesk.allowRepoLocalContext`, default **false**), add it to `.git/info/exclude` (local, never committed). **Never** edit `.gitignore` for this.
- No telemetry. Nothing leaves the machine except the provider calls.

## 9. Tech requirements

- TypeScript, strict mode. VS Code engine ≥ latest stable minus 2. Bundle with esbuild. Webviews in React + Vite, with a strict CSP.
- Layers: `core/` (model, vault repo, index; no `vscode` import, unit-testable), `providers/`, `ui/` (tree, webviews, commands), `extension.ts` (wiring).
- Typed message protocol between extension and webviews.
- Tests: Vitest for `core/` (vault read/write, front-matter round-trip, index, key/branch detection, git-guard); `@vscode/test-electron` smoke test for activation and commands.
- Write files atomically (write temp, then rename). Tolerate hand-edited or invalid front-matter (show a warning, don't crash).
- Must work on **Windows** first (my main machine), and also on macOS/Linux. Handle paths and line endings correctly.
- Settings: `agentdesk.vaultPath`, `agentdesk.defaultProvider`, `agentdesk.phases`, `agentdesk.autoArchiveDays`, `agentdesk.notifications`, `agentdesk.allowRepoLocalContext`, `agentdesk.worktreeRoot`.
- README with setup (Copilot CLI/SDK auth, optional Claude Code), screenshots placeholders, and keybindings.

## 10. Build phases (each ends with a working, testable extension)

1. **Skeleton + vault:** extension scaffold, vault layout, git-guard, projects/items/labels CRUD via commands, tree view, status bar.
2. **Copilot chat:** provider interface, Copilot SDK provider (+ `vscode.lm` fallback), chat webview with streaming, transcripts saved to markdown, resume, auto-titles, files touched + diff.
3. **Kanban board:** board webview, drag between phases, filters, work item detail panel with drag-and-drop context files.
4. **Search + archive:** index (incl. PDFs), search QuickPick with filter syntax, archive/restore, auto-archive.
5. **Workflow layer:** Jira-paste work item creation, branch detection, worktrees, quick switcher, handoff notes, Today view, notifications.
6. **Claude Code provider** (optional), polish, README.

Before phase 1, confirm with me: the default vault path, and whether worktrees should live next to the repo or under `agentdesk.worktreeRoot`.
