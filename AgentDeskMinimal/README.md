# AgentDesk Minimal (prototype)

A separate, minimal VS Code extension next to AgentDesk. It has no chat of its own. It reads the agent sessions that Claude Code and Copilot (the CLI and VS Code's Agents window) keep on disk, and shows them on a kanban board:

- Columns: Planning, Implementing, Validating, Complete. Drag a card to change its phase.
- Click a card to open the session in the Agents window (`workbench.action.chat.openSessionInAgentsWindow`).
- Right-click a card, or use its ⋯ button, to resume it in a terminal, set its project, or show the session file.
- A project filter (by default the session's repo folder), a "Hide complete" toggle, and zoom (slider or Ctrl + wheel).

The board opens as an editor tab (**AgentDesk Minimal: Open Board**) and as a sidebar view, the AgentDesk Minimal icon in the activity bar.

Phases and project names are kept in the extension's global storage (`board.json`). The sessions' own files are only read.

## Where sessions come from

- Claude Code: `~/.claude/projects/<folder>/<id>.jsonl`
- Copilot: `~/.copilot/session-state/<id>/workspace.yaml` and `events.jsonl`

## What the prototype is for

**AgentDesk Minimal: Diagnose** writes to the "AgentDesk Minimal" output channel:
- which window the extension runs in
- which agent commands exist there
- how many sessions it found

Opening a session in the Agents window also logs the URI it tried. That way we learn whether the Agents window shows extension views, and which session URIs it accepts.

## Build

```powershell
npm install
npm run build
npm run package
code --install-extension agentdesk-minimal-0.0.1.vsix --force
```
