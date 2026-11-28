# Changelog

## 0.0.1 (unreleased)

First version: the whole v1 plan (slices S-00 to S-38 and S-42). "Claude Code
on the Copilot plan" (S-39 to S-41) is parked until after v1.

### Vault

- Vault folder outside git (`agentdesk.vaultPath`), Markdown files with YAML
  front-matter: `project.md`, `item.md`, session transcripts, `handoff.md`,
  `agentdesk.json`, `context/` and `archive/`.
- Atomic writes, tolerant readers (invalid front-matter warns, never crashes),
  note bodies kept byte for byte, CRLF tolerated.
- File watcher: hand edits and dropped-in files show up right away.
- In-memory catalog of front-matter only; full transcripts load on open.

### Tree, board and work item panel

- The sidebar is now a custom webview (`agentdesk.sidebar`) instead of the
  native tree: projects are full-width banners in their color, work items
  carry a phase pill, sessions show a relative time and live status and are
  sorted by last activity (front-matter `updated`), newest first. "Inbox" is
  gone (sessions without a work item show under a quiet "Unfiled" group when
  there are any), Today became a compact "Live" strip, the billing route left
  the row (still in the tooltip), and the Archive sits at the bottom after a
  gap. All former context-menu actions are on right-click and "…".
- Sidebar: the codicons are back (project icon in its color, phase icons on
  work items, session status icons), from the bundled `@vscode/codicons`
  font. Done sessions fold into a collapsed "Done (n)" row per work item
  (and in Unfiled). Sessions have an Archive hover button; done sessions not
  active for `agentdesk.autoArchiveSessionsDays` (default 14, `0` = off) are
  archived by the daily auto-archive run (with Undo; never live or open
  ones). The Archive has a search box (projects, items by key and title,
  sessions, with project › item as context) and Restore on hover and in the
  menu; a tree filter also shows its archived matches there. **Open
  Session** lists archived sessions as "(archived)" with a Restore button.
- Tree with Today, Inbox, projects (color, icon), work items (phase, labels),
  sessions (live status) and Archive; filter with the search syntax;
  needs-input badge.
- Projects, work items, labels and phases: create, edit, rename, change phase,
  label colors, configurable phases.
- Kanban board with drag-and-drop between phases, project and label filters,
  search, show Complete and show archived, live dots, a "Move to Validating?"
  hint and a zoom slider (also Ctrl/Cmd + wheel). A card click opens the
  item's latest chat (or starts one); right-click or "⋯" has New session,
  Item details… and Move to.
- Default phases Planning, Implementing, Validating, Complete; items with the
  earlier default names (New, Analysis, Implementation, Review, Bugfix, Done)
  show in the matching column without a rewrite.
- Work item panel: notes, context files (Add Files… and drag and drop),
  sessions, files touched, branch and worktree, handoff.
- Status bar with the active work item; quick switcher (`Ctrl+Alt+P`).

### Chat

- Own chat panel: streaming Markdown, code blocks with copy and insert,
  collapsible tool calls, inline Approve / Deny / Always prompts, files-touched
  chips with diffs, `@file` and `#context` mentions, model picker.
- Transcripts saved at turn end with full tool output; resume; auto-titles.
- Generated system context: work item, notes, context file list, pinned
  files, handoff.
- Wrap Up writes `handoff.md`; Continue starts a new session from it.
- Notifications when a hidden session finishes or needs input.

### Providers

- Copilot SDK (`@microsoft/copilot-sdk`, runtime shipped per platform) with
  tools, permissions, files touched and resume; sign-in through `gh` or the
  Copilot CLI.
- `vscode.lm` fallback with a minimal agent loop (read, list, search, propose
  edit).
- Claude Code (Anthropic billing) through the Claude Agent SDK against a
  user-installed, logged-in `claude` CLI, with tools, permissions, files
  touched and resume.
- Billing route per session (`billing: copilot | anthropic`) with a badge.
- Open a work item in VS Code's built-in Claude agent (Copilot plan).

### Search and archive

- Full-text index (SQLite FTS5) over transcripts, notes, labels, keys,
  branches and context files including PDFs, in a worker thread; fuzzy name
  matching; filter syntax (`project:`, `label:`, `phase:`, `provider:`,
  `in:archive`, `before:`, `after:`, ticket keys).
- Archive and restore for projects, work items and sessions; auto-archive of
  Done items (`agentdesk.autoArchiveDays`).

### Git workflow

- New work item from ticket text (key detection, `context/ticket.md`, branch,
  worktree under `agentdesk.worktreeRoot`).
- Branch detection sets the active work item.
- Several VS Code windows on one vault: shared live status, one owner per
  session, cross-window lock, one index writer.

### Safety

- Git-guard with a fail-closed write lock.
- Vault-leak flags on agent writes and shell commands; per-turn `git status`
  check for writes made through a shell.
- Repo-local context folder only via `.git/info/exclude`
  (`agentdesk.allowRepoLocalContext`, off by default).
- No telemetry; telemetry turned off for the agent child processes.

### Packaging

- Per-platform `.vsix` (`npm run package`, `vsce package --target`), built
  and uploaded by CI on Windows, Linux and macOS.
- README with setup, settings, commands, keybindings, vault format and safety
  rules; CI checks that every setting, command and keybinding is documented
  and that no telemetry package ships.
