# AgentDesk
Organisation of your Contexts and more inside VSCode

## Setup (development)

Requirements: Node.js 22+, VS Code 1.146 or newer.

```sh
npm install
npm run check        # typecheck + tests for changed files + build
npm run check:full   # typecheck + all unit tests + build
npm run ci           # check:full + package agentdesk-<version>.vsix
```

Press F5 in VS Code (or install the `.vsix`) to run the extension.

### Vault

AgentDesk reads its data from a vault folder outside any git repository,
set with `agentdesk.vaultPath`. Empty means `C:\AgentDeskVault` on Windows
and `~/AgentDeskVault` on macOS/Linux. AgentDesk never creates the folder on
its own. Each project is `projects/<slug>/project.md` with front-matter:

```yaml
---
name: Shop Backend
icon: package        # codicon id
color: orange
repos:
  - C:\code\shop-backend
defaultProvider: copilot   # or claude-code
---
```

Copilot / Claude Code setup and keybindings: to be written (S-43).
