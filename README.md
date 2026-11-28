# AgentDesk

A simple organiser for AI chat sessions inside VS Code. Sessions are grouped
under **work items** (a ticket, feature or bug), which belong to **projects**.
A kanban board shows the work items by **phase**. Your working context (ticket
text, PDFs, notes) lives in a **vault** folder outside every git repository,
so it can be given to the agent without ever being pushed to GitHub.

- Chat with **GitHub Copilot** (the Copilot SDK agent, or VS Code's language
  model API as a fallback) or with **Claude Code**, in AgentDesk's own chat
  panel: streaming answers, inline Approve / Deny / Always prompts,
  files-touched chips that open a diff.
- A sidebar with your projects as colored banners, their work items and
  sessions (most recently active first, live ones on top), a **Live** strip
  for running sessions, **Unfiled** sessions (chats not attached to a work
  item) and the **Archive** at the bottom; codicons as in VS Code's own
  trees; done sessions fold into a collapsed **Done (n)** row; archive a
  session from its hover button, and old done sessions are archived
  automatically; the Archive has a search box and **Restore** on every row;
  right-click or "…" on any row for its actions; a
  **board** with drag-and-drop phases; a **work item panel** with notes,
  context files, sessions, files touched and the handoff note.
- **Search** over everything (transcripts, notes, labels, keys, branches,
  context files including PDFs), with a filter syntax.
- **Never lose track:** work items from pasted ticket text, branch
  detection, a quick switcher, handoff notes ("Wrap Up" / "Continue"),
  notifications and auto-archive.
- **No telemetry.** Nothing leaves your machine except the calls to the chat
  provider you picked.

## Screenshots

Screenshots go in [`docs/screenshots/`](docs/screenshots/) (placeholders, not
taken yet): the tree with Today and a project, the board, the chat panel with
a permission prompt, the work item panel, and the search picker.

## Requirements

- VS Code 1.146 or newer.
- `git` on `PATH` (the vault check, branches, worktrees and files touched use
  it).
- At least one chat provider, see [Setup](#setup).

## Install

AgentDesk is packaged per platform, because it ships the Copilot SDK's
runtime for one operating system and CPU. Install the `.vsix` that matches
your machine (`agentdesk-win32-x64-<version>.vsix`, `-linux-x64-`,
`-darwin-arm64-`, …) with **Extensions: Install from VSIX…**, or build it
yourself (see [Development](#development)).

## Setup

### 1. The vault

AgentDesk keeps all its data in one folder, the **vault**: setting
`agentdesk.vaultPath`. Empty means `C:\AgentDeskVault` on Windows and
`~/AgentDeskVault` on macOS and Linux. AgentDesk never creates that folder on
its own: create it (anywhere **outside** a git repository), then use
**AgentDesk: New Project** to add your first project and its repo folders.

If the vault is inside a git working tree, inside one of your project repos,
or `git` can't be run, AgentDesk shows a blocking error and refuses every
write until that's fixed (see [Safety](#safety)).

### 2. Chat providers

`agentdesk.defaultProvider` picks the provider for new sessions; a project can
override it with `defaultProvider` in its `project.md`. Every session records
which account pays for it (`billing: copilot` or `billing: anthropic`), and
the chat header shows it as a badge: **Billed: Copilot plan** or **Billed:
Anthropic** ("(inferred)" for older sessions that predate the field). A
session never changes its billing route: reopening it under a different
route shows it read-only.

**Switching provider, model and effort per session.** Until you send the
first message, the chat header has a provider switch (Copilot / Claude Code;
unavailable ones are greyed out with the reason): switching starts the
session on the other provider in the same place. After the first message the
provider is fixed. **AgentDesk: New Session with…** asks for the provider
first. The model picker lists your favourite models first (★ next to it adds
or removes the current model from `agentdesk.favoriteModels`); a new session
starts with the project's `defaultModel`, else `agentdesk.defaultModels` for
the provider, else the provider's default. The **Effort** slider (`default`,
`low` … `max`) applies from the next message and is saved in the session
(`effort`); it starts at `agentdesk.defaultReasoningEffort`. Models with fewer
levels get the nearest one (a note says so); the VS Code language model
fallback has no effort setting.

**Modes.** The picker first in the message box toolbar (Shift+Tab in the
message box cycles it) sets how tools are approved, at once and mid-turn
too: **Ask before edits** (default), **Edit automatically** (file edits are
approved), **Plan mode** (the agent researches and proposes a plan; approve
it in the Plan card to continue editing automatically or asking, or keep
planning with feedback) and **Bypass permissions** (everything is approved,
shown in the warning color). Requests that would copy vault content still ask
in every mode. The mode is saved in the session (`mode`); new sessions start
in `agentdesk.defaultMode`. The VS Code language model fallback has no plan
mode.

#### GitHub Copilot (default): Copilot SDK

- Needs a GitHub Copilot subscription and a GitHub sign-in that the Copilot
  runtime can use: run `gh auth login` (GitHub CLI) or `copilot login`
  (Copilot CLI) once in a terminal. No separate Copilot CLI install is needed:
  the runtime ships inside AgentDesk.
- The runtime runs as a child process; AgentDesk checks at the start of a
  session that it starts and reports signed in within 3 seconds.
- The model picker offers **Auto** plus whatever your plan lists; a project
  can set `defaultModel`.
- Tools run in the agent: reads inside the session folder (the work item's
  worktree or the project repo) and the item's `context/` folder are allowed;
  writes, shell commands, web and MCP calls ask you in the chat.
- Billed to your Copilot plan.

#### Fallback: VS Code language model API

If the Copilot SDK isn't available (not signed in, runtime missing, start
timed out), a Copilot session uses `vscode.lm` with the GitHub Copilot Chat
extension's models instead, and the chat shows a notice with the reason. This
route runs AgentDesk's own small agent loop with four tools: read a file, list
files, search text, and propose an edit (shown as a diff for approval and
applied with a workspace edit). No shell. Also billed to your Copilot plan.

#### Claude Code (Anthropic billing)

- Install the Claude Code CLI yourself and sign in: `claude` (version 2.1.261
  or newer) on `PATH` or in its usual install folder, and `claude auth status`
  reporting logged in. AgentDesk bundles only the Claude Agent SDK's
  JavaScript and runs it against **your** CLI; it never ships a CLI binary.
- Set `agentdesk.defaultProvider` to `claude-code` (or `defaultProvider:
  claude-code` in a project). If the CLI is missing, too old or logged out,
  new sessions fall back to Copilot with a notice. Copilot never falls back
  onto Claude Code, so a fallback never moves you onto an Anthropic bill.
- Models: the list your CLI reports (its aliases such as `default`, `opus`,
  `sonnet`, `haiku`, read once per CLI version without a model call), plus the
  current models by id (`claude-opus-5-5`, `claude-sonnet-5-5`, …). An older
  CLI maps its aliases to older models: run `claude update` for the newest ones.
- Your own Claude Code allow rules don't apply (`settingSources: []`): every
  write and shell command asks in the chat.
- Billed by Anthropic (your Claude subscription or API account).

#### Claude on the Copilot plan: VS Code's built-in Claude agent

VS Code has its own Claude agent, billed to the Copilot plan. Turn it on with
the VS Code setting `chat.agentHost.claudeAgent.enabled` (needs a Copilot
plan that includes it). AgentDesk detects it at runtime and then offers
**Open in VS Code Claude Agent** on a work item: it opens a new Claude agent
session with the item's context (notes, context files, handoff, pinned files)
as the first prompt (or on the clipboard, if VS Code doesn't accept a
prompt), and records a stub session in the work item. AgentDesk has no
transcript for these sessions; they stay in VS Code's own session list.

Running the Claude Code harness itself on the Copilot plan ("Claude Code on
the Copilot plan", plan slices S-39–S-41) is **parked** until after v1.

## Concepts

| Concept | What it is |
|---|---|
| **Project** | A codebase: name, icon (codicon id or emoji), color, one or more repo folders, default provider and model. |
| **Work item** | A ticket, feature or bug in a project: optional key (`SHOP-482`), title, phase, labels, branch, optional worktree, notes, context files, pinned files. |
| **Session** | One chat: title, provider, model, billing, transcript, files touched, summary. A session without a work item shows under **Unfiled** in the sidebar (stored in the vault's `inbox/`) and can be moved later. |
| **Label** | A free tag with a color. |

Phases (setting `agentdesk.phases`) default to Planning → Implementing →
Validating → Complete. Items that still carry an earlier default name keep
their column: New and Analysis show in Planning, Implementation and Bugfix in
Implementing, Review in Validating, Done in Complete; nothing is rewritten.
Session status (idle, running, needs input, error, done) is automatic and
separate from the phase.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `agentdesk.vaultPath` | `""` | Vault root folder; must be outside every git repository. Empty means `C:\AgentDeskVault` (Windows) or `~/AgentDeskVault`. Machine scope. |
| `agentdesk.phases` | `[]` | Phases in board order: names (`"Validating"`) or `{ "name": "Validating", "color": "orange", "icon": "eye" }`. Empty, or any invalid entry, means the defaults. |
| `agentdesk.defaultProvider` | `copilot` | Provider for new sessions: `copilot` (Copilot SDK, else `vscode.lm`) or `claude-code` (Anthropic billing). |
| `agentdesk.defaultModels` | `{}` | Default model per provider for new sessions, e.g. `{ "claude-code": "opus" }`. A project's `defaultModel` wins. |
| `agentdesk.favoriteModels` | `[]` | Favourite models (`<provider>:<model>`), listed first in the chat's model picker. |
| `agentdesk.defaultReasoningEffort` | `default` | Reasoning effort for new sessions: `default` (model decides), `low`, `medium`, `high`, `xhigh`, `max`. |
| `agentdesk.defaultMode` | `default` | Chat mode for new sessions: `default` (ask before edits), `acceptEdits` (edit automatically), `plan` (plan mode), `bypass` (bypass permissions; vault-leak requests still ask). |
| `agentdesk.notifications` | `true` | Notify with "Open" when a session in a hidden or unfocused panel finishes, fails or needs input. A project turns them off with `notify: false`. |
| `agentdesk.autoArchiveDays` | `14` | Work items in Complete for longer than this are archived once a day (with Undo). `0` turns auto-archive off. |
| `agentdesk.autoArchiveSessionsDays` | `14` | Sessions marked done and not active for longer than this are archived by the same daily run (with Undo); running, waiting and open sessions never are. They stay searchable (sidebar Archive search, **Open Session** lists them as "(archived)") and can be restored. `0` turns it off. |
| `agentdesk.allowRepoLocalContext` | `false` | Offers **Create Repo-Local Context Folder** (see [Safety](#safety)). |
| `agentdesk.worktreeRoot` | `""` | Folder for worktrees created from ticket text, as `<root>/<project>/<item>`; must be outside the vault. Empty means `C:\AgentDeskWorktrees` (Windows) or `~/AgentDeskWorktrees`. Machine scope. |

AgentDesk never writes settings into a repository (no `.vscode/settings.json`).

### Settings page

**AgentDesk: Open Settings** (`agentdesk.openSettings`, or the gear in the
AgentDesk tree's title bar) opens a settings page with real controls: the
default provider with each provider's live status and billing (Copilot SDK
signed in or falling back to VS Code LM; the `claude` CLI found, its version
and login) and a Re-check button; per provider the model list with favourites
(★, reorderable), the default model and a field for model ids the provider
doesn't list; the reasoning effort slider; the default mode; and the vault folder, worktree
folder, notifications, auto-archive days, repo-local context and the phases
(read-only, edited in `settings.json`). Every change is saved to your user
settings; the page updates live when the settings change elsewhere.

## Commands

All commands are in the Command Palette under **AgentDesk:**; most are also
in the tree's context menus.

| Command | Title | What it does |
|---|---|---|
| `agentdesk.refreshTree` | Refresh | Re-reads the vault and refreshes the tree. |
| `agentdesk.newProject` | New Project | Creates `projects/<slug>/project.md` (name, icon, color, repos). |
| `agentdesk.editProject` | Edit Project | Changes a project's name, icon, color, repos and default provider. |
| `agentdesk.newItem` | New Work Item | Creates a work item in a project. |
| `agentdesk.newItemFromTicket` | New Work Item from Ticket Text | Reads ticket text from the clipboard, detects the key, saves `context/ticket.md`, and offers a branch and a worktree. |
| `agentdesk.renameItem` | Rename | Renames a work item (the folder name stays). |
| `agentdesk.changePhase` | Change Phase | Moves a work item to another phase. |
| `agentdesk.editItemLabels` | Labels… | Sets a work item's labels. |
| `agentdesk.manageLabels` | Manage Labels | Renames, recolors and deletes labels. |
| `agentdesk.openItem` | Open Work Item | Opens the work item panel. |
| `agentdesk.openBoard` | Open Board | Opens the kanban board. |
| `agentdesk.setActiveItem` | Set Active Work Item | Makes a work item active (status bar, default for new sessions). |
| `agentdesk.clearActiveItem` | Clear Active Work Item | Clears the active work item. |
| `agentdesk.pickActiveItem` | Pick Active Work Item | Picks the active work item from a list. |
| `agentdesk.quickSwitch` | Switch to Work Item | Quick switcher: opens a work item's worktree or repo (checking out its branch) and its last session. |
| `agentdesk.newSession` | New Session | Starts a chat in a work item or the Inbox. |
| `agentdesk.newSessionWith` | New Session with… | Picks the provider (Copilot or Claude Code, with its billing), then starts a chat like New Session. |
| `agentdesk.openSession` | Open Session | Opens a session's chat panel (asks which one from the palette). |
| `agentdesk.renameSession` | Rename Session | Renames a session (stops auto-titles). |
| `agentdesk.moveSession` | Move to Work Item… | Moves a session to another work item or the Inbox. |
| `agentdesk.markSessionDone` | Mark as Done | Sets a session's status to done. |
| `agentdesk.wrapUp` | Wrap Up | Asks the provider for a summary (done, open questions, next steps), saves it and writes `handoff.md`. |
| `agentdesk.continueItem` | Continue | Starts a new session in a work item with its handoff as context. |
| `agentdesk.addContextFiles` | Add Context Files… | Copies files into the work item's `context/` folder. |
| `agentdesk.pinToWorkItem` | Pin to Work Item | Pins a file (Explorer context menu) to a work item; pinned files go into every new session's context. |
| `agentdesk.revealFilesTouched` | Reveal Files Touched | Lists the files a session changed and opens their diffs. |
| `agentdesk.openVaultFolder` | Open Vault Folder | Opens a project's or work item's vault folder in the OS file manager. |
| `agentdesk.filterTree` | Filter Tree… | Filters the tree with the [search syntax](#search). |
| `agentdesk.clearTreeFilter` | Clear Filter | Removes the tree filter. |
| `agentdesk.search` | Search | Full-text search with filters; opens the session at the matching turn. |
| `agentdesk.rebuildSearchIndex` | Rebuild Search Index | Rebuilds the search index from the vault. |
| `agentdesk.archive` | Archive | Moves a project, work item or session into `archive/`. |
| `agentdesk.restore` | Restore | Moves an archived entry back. |
| `agentdesk.runAutoArchive` | Run Auto-Archive Now | Runs the auto-archive job now. |
| `agentdesk.createRepoLocalContext` | Create Repo-Local Context Folder | Creates `.agentdesk-context/` in a repo and lists it in `.git/info/exclude`. Only shown when `agentdesk.allowRepoLocalContext` is on. |
| `agentdesk.openInClaudeAgent` | Open in VS Code Claude Agent | Opens a work item in VS Code's built-in Claude agent. Only shown when that agent is available. |
| `agentdesk.openExternalSession` | Show External Session | Internal: the click action of a Claude agent stub session in the tree. Hidden from the palette. |
| `agentdesk.openSettings` | Open Settings | Opens the AgentDesk settings page (also the gear in the tree's title bar). |

## Keybindings

| Key (Windows / Linux) | Key (macOS) | Command |
|---|---|---|
| `Ctrl+Alt+P` | `Cmd+Alt+P` | Switch to Work Item (`agentdesk.quickSwitch`) |
| `Ctrl+Alt+F` | `Cmd+Alt+F` | Search (`agentdesk.search`) |

Clicking the status bar entry (`$(icon) Project › KEY · Phase`) also opens
the quick switcher.

## Search

**AgentDesk: Search** (`Ctrl+Alt+F`) searches session transcripts (including
full tool output), titles, summaries, work item notes, labels, keys, branches
and the text of context files (Markdown, text and PDF). Results are grouped
by type and ranked by relevance and recency; picking a session opens it at
the matching turn. The board's search box and **Filter Tree…** take the same
syntax.

| Filter | Meaning |
|---|---|
| `project:shop` | Project slug or name starts with `shop`. |
| `label:backend` | Has this label (several `label:` filters must all match). |
| `phase:review` | Phase name contains `review`; quote spaces: `phase:"In Review"`. |
| `provider:claude` | Sessions of a provider: `claude` / `claude-code` / `anthropic`, or `copilot` / `lm`. |
| `in:archive` | Only archived content (otherwise archived results rank lower). |
| `before:2026-10-01`, `after:2026-09-01` | Last updated before / after that day. |
| `SHOP-482` | A ticket key: the work item, its sessions and context files. |
| `"exact words"` | Quoted text. |

Everything else is free text (prefix and fuzzy matching). Several values of
one filter are alternatives; different filters must all match. Example:
`project:shop label:backend phase:review provider:claude in:archive before:2026-10-01 discount`.

The index lives in VS Code's global storage, outside the vault, and can
always be rebuilt from the vault (**Rebuild Search Index**).

## Vault layout and file formats

Everything is Markdown with YAML front-matter, readable and editable by hand.
Hand edits and dropped-in files show up right away. Invalid front-matter is
reported in the **AgentDesk** output channel and shown with a warning; it
never crashes the view, and note bodies are kept byte for byte.

```
AgentDeskVault/
  agentdesk.json                      labels, phases snapshot, schema version
  projects/
    shop-backend/
      project.md                      name, icon, color, repos, defaultProvider, defaultModel, notify
      items/
        SHOP-482-checkout-discounts/
          item.md                     key, title, phase, labels, branch, worktree, pinned, …; body = your notes
          context/                    your files: ticket.md, PDFs, notes (dropped in or added)
          sessions/
            2026-11-28-0915-analyse-discount-rules.md
          handoff.md                  latest "where I left off" (previous one in handoff.prev.md)
  inbox/sessions/…                    sessions without a work item
  archive/…                           archived projects, items and sessions, same layout, still searchable
```

- **`project.md`:** `name` (required), `icon`, `color` (gray, red, orange,
  yellow, green, teal, blue, purple, pink), `repos` (folders), optional
  `defaultProvider` (`copilot` / `claude-code`), `defaultModel`, `notify`
  (`false` turns notifications off for the project). The body is free notes.
- **`item.md`:** `key`, `title`, `phase`, `phaseChangedAt`, `labels`,
  `branch`, `worktree`, `pinned` (`vault:context/<file>` or
  `repo:<repo-folder>/<path>`), `created`, `updated`, `archived`. The body is
  your notes. Folder name: `<KEY>-<title-slug>`, at most 60 characters.
- **Session files:** `<YYYY-MM-DD-HHmm>-<title-slug>.md`. Front-matter: `id`,
  `title`, `titleSource` (`auto` / `manual`), `workItem`, `provider`, `model`,
  `billing`, `providerSessionId` (to resume the SDK session), `status`
  (`idle`, `error` or `done`; live status is never written), `created`,
  `updated`, `archived`, `filesTouched`, `summary`. The body is the
  transcript: one block per turn (you, assistant, tool, shell, file edit,
  permission, notice) between `<!-- agentdesk:turn … -->` and
  `<!-- agentdesk:end n -->` markers. A file whose markers don't line up
  opens read-only and is never overwritten.
- **`handoff.md`:** written by **Wrap Up**: `## Done`, `## Open questions`,
  `## Next steps`, plus the source session. New sessions in the work item get
  it as context.
- **`agentdesk.json`:** `schemaVersion`, `labels` (`name`, `color`) and a
  snapshot of the phases. Phases themselves come from the
  `agentdesk.phases` setting.
- **`archive/`:** mirrors the live layout (`archive/projects/…`,
  `archive/inbox/sessions/…`). Archived entries keep their names and stay in
  search; **Restore** moves them back.

Outside the vault, in VS Code's global storage for AgentDesk: the search
index, pre-edit snapshots for the files-touched diffs, and a `runtime/`
folder with the live session status files and the cross-window locks.

## Safety

The vault holds material that must never reach GitHub. AgentDesk enforces
that in layers:

1. **Vault outside git (git-guard).** On startup, when `agentdesk.vaultPath`
   changes and when projects change, AgentDesk checks that the vault is not
   inside a project repo and that `git rev-parse --is-inside-work-tree` says
   no. It fails closed: if `git` is missing or errors, the vault is treated
   as unsafe.
2. **Write lock.** Until the check passes, and whenever it fails, every vault
   write is refused and the tree shows the vault as write-locked.
3. **Vault-leak flags.** A write or shell command an agent proposes is flagged
   (red, no "Always" option, never approved by a rule) when it writes into
   the vault, names a vault path (also in `/c/…`, `/mnt/c/…` or `~/` form), or
   its content equals a context file or repeats 10 consecutive lines of one.
4. **Per-turn git status check.** Agents can write through a shell without
   asking. After every turn AgentDesk compares `git status` and file hashes
   with the state before the turn, adds new changes to files touched, and
   flags a changed file whose content matches a vault context file, with
   **Delete File** (to the trash) and **Keep**. This finds a copy after the
   fact; it can't prevent it.
5. **Repo-local context only through `.git/info/exclude`.** If you really want
   a context folder inside a repo, turn on `agentdesk.allowRepoLocalContext`
   and run **Create Repo-Local Context Folder**: it creates
   `.agentdesk-context/` and lists it in the repo's local `.git/info/exclude`
   (in a worktree, the main repo's). AgentDesk never edits `.gitignore`.
6. **Permissions.** Approve, Deny, or Always (for this session, per kind of
   tool). Stop or closing the panel denies everything pending. Paths are
   resolved through symlinks and junctions before they are checked.
7. **Never `.vscode/settings.json`.** AgentDesk stores nothing in a repository's
   VS Code settings.
8. **No telemetry.** AgentDesk has no telemetry or analytics code and no such
   dependency (checked in CI by `scripts/check-telemetry.mjs`). The agent
   processes it starts get their telemetry turned off: the Copilot runtime
   with `COPILOT_TELEMETRY_DISABLED=true` and `telemetryEnabled: false` per
   session, the Claude Code CLI with `DISABLE_TELEMETRY=1` and
   `DISABLE_ERROR_REPORTING=1`. The only network traffic is the provider's
   own model calls.

## Several windows on one vault

You can open several VS Code windows at once (one per project or worktree),
all on the same vault:

- Live status is shared: the tree, Today, badges and the board show running
  and needs-input sessions from every window.
- A session is live in one window only. Opening it elsewhere shows it
  read-only, with a notice naming the window that owns it, and only that
  window sends its notifications.
- Changes to `agentdesk.json`, archive moves and the auto-archive job run
  under one cross-window lock; single files such as `item.md` are written
  atomically (the last write wins).
- One window at a time updates the search index; the others read it and take
  over if that window closes.
- The quick switcher opens the target in a new window if the current one has
  a running session, so switching never kills a chat.

## Workflow

- **Today:** running and needs-input sessions, work items active in the last
  3 days, and stale items (Implementing or Validating, no activity for 7 days).
- **Ticket text:** copy a ticket, run **New Work Item from Ticket Text**: the
  key (`SHOP-482`) is detected, the text saved as `context/ticket.md`, and a
  branch `feature/SHOP-482-<slug>` and a worktree under
  `agentdesk.worktreeRoot` are offered.
- **Branch detection:** checking out a branch that matches a work item's
  `branch` or contains its key makes that item active; an unknown key offers
  to create one.
- **Handoff:** **Wrap Up** writes `handoff.md`; **Continue** starts a new
  session with it as context.
- **Phase hint:** a board card in Implementing whose sessions touched files
  suggests "Move to Validating?". Nothing moves on its own.
- **Board cards:** a click (or Enter) opens the item's most recent chat, or
  starts a new session when it has none; Space picks a card up to move it.
  Right-click or the "⋯" button: Open chat, New session, Item details…, Move
  to a phase. The zoom slider (50–100 %, also Ctrl/Cmd + mouse wheel over the
  board) narrows the columns; it is remembered for the board.

## Development

Requirements: Node.js 22+.

```sh
npm install
npm run check        # typecheck + lint + tests for changed files + build
npm run check:full   # typecheck + lint + all unit tests + build + README/telemetry checks
npm run package      # agentdesk-<target>-<version>.vsix for this machine
npm run ci           # check:full + package
npm run test:smoke   # activation smoke test in a real VS Code (@vscode/test-electron)
```

Press F5 in VS Code to run the extension from source.

### Packaging

The Copilot SDK can't be bundled: it finds its per-platform runtime
(`@microsoft/copilot-sdk-<platform>`) in `node_modules`, and npm installs only
the current platform's package. So every `.vsix` is built for one target:
`npm run package` runs `scripts/package.mjs`, which maps the machine to a
`vsce` target (`win32-x64`, `linux-x64`, `darwin-arm64`, …) and fails if the
runtime for it isn't installed. CI builds `win32-x64` on Windows, `linux-x64`
on Ubuntu and `darwin-arm64` on macOS, and uploads each `.vsix`.
`.vscodeignore` is an allow-list: the bundles in `dist/`, `media/`, and the
SDK with its runtime dependencies, without type declarations, source maps,
docs or unused module formats.

`scripts/check-readme.mjs` fails the build if a setting, command or
keybinding in `package.json` is not mentioned in this README.
`scripts/make-icons.py` (Pillow) regenerates `media/icon.png` and the activity bar
icon `media/agentdesk.png` from `assets/agent-icon-source.png`.

## License

Copyright (c) 2026 the AgentDesk authors. All rights reserved. See
[LICENSE](LICENSE).
