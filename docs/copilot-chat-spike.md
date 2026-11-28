# Spike: VS Code's Copilot Chat as AgentDesk's chat UI

Question: can a setting `agentdesk.copilotChatUi: 'agentdesk' | 'copilot'` make
AgentDesk open **VS Code's own Copilot Chat** in Copilot mode instead of its own
webview, with AgentDesk organising those chats (projects → work items → chats,
board, context, handoffs)?

Researched against **VS Code 1.148.0** (commit `661626d0`, installed at
`%LOCALAPPDATA%\Programs\Microsoft VS Code`), built-in **Copilot Chat 0.76.0**
(`resources/app/extensions/copilot`), `@types/vscode` 1.146 in this repo.
Evidence is quoted from the minified workbench bundle
`resources/app/out/vs/workbench/workbench.desktop.main.js` (abbreviated **WB**)
and `extensions/copilot/dist/extension.js` (**CP**). Minified names (`t`, `b`, …)
are as in the bundle.

Scripts (throwaway, not shipped): `spikes/copilot-chat/run.mjs` +
`spikes/copilot-chat/ext/probe.js` (runs in the installed Code.exe with a temp
`--user-data-dir`, no model requests), `spikes/copilot-chat/inspect-storage.mjs`
(prints only key names/types/sizes of the chat store).

**Ground rule.** The stable extension API has *nothing* about Copilot chat
sessions. `vscode.d.ts` (stable) has exactly one function in `vscode.chat`:

```ts
export namespace chat {
  export function createChatParticipant(id: string, handler: ChatRequestHandler): ChatParticipant;
}
```

The probe's `Object.keys(vscode.chat)` lists ~40 more members
(`onDidDisposeChatSession`, `registerChatSessionItemProvider`,
`createChatSessionItemController`, …) — those are **proposed** APIs
(`chatSessionsProvider`, `chatParticipantPrivate`, …; Copilot Chat enables them
via `enabledApiProposals`) and throw for a marketplace extension. Everything
below is therefore done through **workbench command ids and their argument
objects**, which are public in the sense that any extension can call them, but
are not a documented/versioned contract.

---

## 1. Start — yes

**`workbench.action.chat.open`** (`iD`) opens the panel chat. Its handler (WB,
class `RVi.run`) accepts a string or an object:

```js
async run(e,t){t=typeof t=="string"?{query:t}:t; …
 let S=t?.mode?b.input.currentChatModesObs.get().findModeByName(t.mode):this.mode;
 if(t?.modelSelector){ … selectLanguageModels(t.modelSelector) …}
 if(t?.toolsInclude||t?.toolsExclude){…}
 if(t?.previousRequests?.length&&b.viewModel)for(let{request:I,response:w}of t.previousRequests)n.addCompleteRequest(…)
 if(t?.attachScreenshot){…}
 if(t?.attachFiles)for(let I of t.attachFiles){let w=I instanceof M?I:I.uri,k=I instanceof M?void 0:I.range;await p.exists(w)&&b.attachmentModel.addFile(w,k)}
 if(t?.attachHistoryItemChanges)…  if(t?.attachHistoryItemChangeRanges)…
 if(t?.query&&(t.isPartialQuery?(…b.setInput(t.query)):(…t.preserveInput?y=b.acceptInput(t.query,{preserveInput:!0}):(b.setInput(t.query),y=b.acceptInput()))),t?.toolIds…
 if(b.focusInput(),t?.blockOnResponse){let I=await y; … return k?{...I.result,...k}:{...I.result}}}
```

Argument shape (all optional):

| key | effect |
|---|---|
| `query: string` | text; sent unless `isPartialQuery` |
| `isPartialQuery: boolean` | `true` = only fill the input box (no model request) |
| `mode: string` | mode **name**: `agent`, `ask`, `edit`, `plan`, or a custom agent name (`findModeByName`); switching mode may clear the session (`handleSwitchToMode` → `needToClearSession` → `newChat`) |
| `attachFiles: (Uri \| {uri, range})[]` | attached if the file **exists** (`fileService.exists`) — no workspace check |
| `modelSelector: LanguageModelChatSelector` | picks the model (throws if none matches) |
| `toolsInclude / toolsExclude / toolIds` | tool enablement / attach tools |
| `previousRequests: {request, response}[]` | seeds fake completed turns into the session (could carry a handoff) |
| `attachScreenshot`, `attachHistoryItemChanges(Ranges)` | screenshot / SCM commits |
| `preserveInput`, `blockOnResponse` | see Q6 |

No folder attachment key (there is an interactive `workbench.action.chat.attachFolder`
picker command only). VS Code itself uses this shape, e.g.
`executeCommand(iD,{mode:"agent",query:c,isPartialQuery:o!=="init",attachFiles:e?[e]:void 0})`.

**New vs current session:** `chat.open` has no "new" flag; it uses
`lastFocusedWidget` or reveals the panel. Call **`workbench.action.chat.newChat`**
(`gS`) first for a fresh panel chat. Per-mode variants
`workbench.action.chat.open<ModeName>` also exist (`x5o`).

**Return value:** `undefined`, unless `blockOnResponse: true` (then the
request's result — no session id). Probe:

```
exec workbench.action.chat.newChat -> undefined
exec workbench.action.chat.open {query, isPartialQuery:true, mode:"agent", attachFiles:[<file outside workspace>]} -> undefined
```

**Editor / other session types:** for every non-local session type the workbench
registers `workbench.action.chat.openNewSessionSidebar.<type>` /
`openNewSessionEditor.<type>` taking `{ prompt, attachedContext?, initialSessionOptions? }`
and these **do return** the session resource (WB):

```js
… let w=await t.sendRequest(f,e.prompt,{agentIdSilent:o.type,attachedContext:y}); …
return{resource:v,sendOutcome:b}
```

The local Copilot chat ("local" type `vs`) is excluded from that loop
(`i.type!==vs&&KMi(…)`), so for plain Copilot Chat there is no such command.
In the temp profile the probe saw only `…openNewSession{Sidebar,Editor}.agent-host-copilotcli`;
with Copilot Chat active the extension adds `copilotcli` (the "Background Agent",
WB: `postInstallCommand:"workbench.action.chat.openNewSessionSidebar.copilotcli"`)
and `copilot-cloud-agent` (CP `package.json` `contributes.chatSessions`).

## 2. Identify — no (public); partly (workaround)

- No stable API to get the id of the chat `chat.open` started, to list sessions,
  or to be told when one is created or a request completes. The only events are
  proposed (`vscode.chat.onDidDisposeChatSession`, chat session item providers —
  `chatSessionsProvider`).
- `chat.open` returns nothing. `openNewSession*.<type>` returns `{resource, sendOutcome}`
  — but only for agent-host / extension session types, not the local Copilot chat.
- `workbench.action.chat.export` output has **no** `sessionId` (WB `toExport()`
  returns `responderUsername, initialLocation, requests`; `sessionId`,
  `creationDate`, `customTitle`, `workingDirectory` are only in `toJSON()`, i.e.
  on disk).
- You can't choose the id: opening `vscode-chat-session://local/<base64url(id)>`
  for an unknown id falls back to `startNewLocalSession(…)` with a random id
  (WB `ChatEditorInput#resolveUntitledFallback`). Probe: a "Chat" tab opened.

**Workaround (fragile):** list the store on disk (Q4) — the newest
`chatSessions/<sessionId>.jsonl` written after AgentDesk sent the first prompt is
the session. AgentDesk can find the folder without guessing: its own
`context.storageUri` is `…/workspaceStorage/<wsid>/<extensionId>`, and the chat
store is the sibling `…/workspaceStorage/<wsid>/chatSessions` (WB:
`Ze(this.environmentService.workspaceStorageHome,b,"chatSessions")` with
`b=getWorkspace().id`). Only works once a request was sent (an unsent chat is
not stored — the probe's temp profile had no `chatSessions` folder after a
partial query).

## 3. Reopen — partly

- **`vscode.open` on `vscode-chat-session://local/<base64url(sessionId)>`** opens
  that chat in an editor: the workbench registers an editor for
  `` `${e}:**/**` `` with `e = vscode-chat-session` (WB `_registerEditor`), and the
  input loads it with `chatService.acquireOrLoadSession(…)`. URI format (WB, `za`):
  `M.from({scheme:"vscode-chat-session",authority:"local",path:"/"+base64url(sessionId)})`.
  Probe: `vscode.open` on such a URI → a chat editor tab. Needs the session id
  (Q2 workaround). Internal URI scheme → medium fragility.
- `workbench.action.chat.openSessionInEditorGroup` / `…InNewEditorGroup` /
  `…InNewWindow` / `…InAgentsWindow` accept `[{ resource: Uri }]` (WB `rur`:
  `M.isUri(t?.resource)?o(t.resource)`), but resolve through the agent-sessions
  model, so only for sessions that view knows.
- `workbench.action.chat.import` with `{ inputPath, target: 'chatViewPane' }`
  reloads an exported JSON — as a **new** session, not the original.
- There is **no** `workbench.action.chat.history` in 1.148. Without an id the
  fallback is `workbench.action.chat.focusAgentSessionsViewer` (S-42 already uses
  it).

## 4. Transcript — partly (export of the focused chat; storage files)

- **Export command:** `workbench.action.chat.export` takes a target `Uri` and
  writes the **last focused** chat widget's session as JSON, no dialog:
  ```js
  async run(o,e){… let a=t.lastFocusedWidget; if(!a||!a.viewModel)return;
   if(!e){… showSaveDialog …} … await n.writeFile(e,Je.fromString(JSON.stringify(c.toExport(),void 0,2)))}
  ```
  Probe: wrote `export.json` with keys `responderUsername, initialLocation, requests`.
  Per request: `requestId, message, variableData, response, agent, timestamp,
  confirmation, editedFileEvents, modelId, modeInfo, …` — `editedFileEvents` gives
  **files touched**. Limitation: only the focused chat (AgentDesk would have to
  open/focus it first), no session id.
- **On disk (1.148):**
  - folder workspace: `%APPDATA%\Code\User\workspaceStorage\<workspaceId>\chatSessions\<sessionId>.jsonl`
    (`.json` = old flat format, still read; `chat.useLogSessionStorage` default on);
  - empty window: `%APPDATA%\Code\User\globalStorage\emptyWindowChatSessions\`;
  - moved sessions: `globalStorage\transferredChatSessions\`;
  - index: storage key `chat.ChatSessionStore.index` (workspace `state.vscdb`),
    `{version:1, entries:{[sessionId]: {sessionId, title, lastMessageDate,
    timing:{created,lastRequestStarted,lastRequestEnded}, initialLocation,
    hasPendingEdits, isEmpty, isExternal, lastResponseState}}}` (WB `hVr`),
    trimmed to recent sessions.
  - User's real store (structure only, `inspect-storage.mjs`): 64 files, all
    `.jsonl`, sizes 1.7 KB – 2.9 MB. Each line is `{kind, k?, v}`: `kind 0` =
    full snapshot `{version, creationDate, customTitle?, initialLocation,
    responderUsername, sessionId, hasPendingEdits, requests[], pendingRequests[],
    inputState{attachments, mode{id,kind}, selectedModel, inputText, selections,
    permissionLevel, contrib}}`; `kind 1` = set value at path `k`
    (e.g. `["requests",0,"…"]`); `kind 2` = append/splice at path `k`
    (e.g. `["requests",0,"response"]` with parts `{kind, value, id}`). Request
    objects carry `requestId, timestamp, agent, modelId, responseId, modelState,
    contentReferences, timeSpentWaiting, completionTokens, promptTokens,
    copilotCredits, modeInfo, response[], message, variableData`.
  - Undocumented, internal, changed format within the last releases (`.json` →
    `.jsonl` mutation log): **high fragility**.
- No stable API to read another participant's messages (`ChatContext.history`
  only exists inside AgentDesk's *own* participant handler).

## 5. Working folder — no for local Copilot Chat; yes for the Copilot CLI agent; attachments yes

- Local Copilot Chat agent mode works on the open workspace. `chat.open` has no
  folder/cwd argument (the model has an internal `_workingDirectory`, only
  serialised in `toJSON`). Edits/reads outside the workspace trigger a
  confirmation (CP: ``The model wants to edit files outside of your workspace``,
  ``… is outside of the current workspace``, "Allow reading…"). So a worktree has
  to be opened (or added as a workspace folder) for Copilot Chat to work there.
  The workbench has `workbench.action.chat.newChatInWorktree`, but it starts an
  **agent-host Copilot** session in a worktree of workspace folder 0, not the
  local chat, and only with `chat.editorWindow.enableWorktree`.
- **Copilot CLI "Background Agent"** (`copilotcli`, via
  `openNewSessionSidebar.copilotcli`) accepts `initialSessionOptions` with
  `repository` (a **folder path**), `branch`, `isolation: 'workspace' | 'worktree'`
  (CP: `_e.optionId===qE&&ke&&…isNewSession(ye)?(…setNewSessionFolder(ye,$t.Uri.file(ke)))`,
  `qE="repository"`, `J1="branch"`, `kV="isolation"`). That is a different agent
  (Copilot CLI SDK), which AgentDesk already drives directly in its own UI.
- **Attachments outside the workspace: yes.** `attachFiles` only checks
  existence. Probe attached a file from `%TEMP%` (outside the workspace) without
  error. So vault `context/` files can be attached; reading them later via tools
  still prompts.

## 6. Status — no (public); partly for the request AgentDesk sends

- No public event/state for "running" / "waiting for approval". (The agent
  sessions model has `Failed / Completed / InProgress / NeedsInput`, WB `Djs`,
  and context keys, all internal.)
- **`blockOnResponse: true`** on `chat.open` makes the command resolve when *that*
  request completes **or** stops at a confirmation, returning e.g.
  `{type:"confirmation",kind:"toolInvocation",toolId}` / `kind:"confirmation"` /
  `"questionCarousel"` / `"elicitation"` (WB `e4s`). AgentDesk could show
  "running" while the promise is pending and "needs approval" when it returns
  that shape — only for the first message it sends, not for later turns the user
  types.
- Workaround: `FileSystemWatcher` on the `chatSessions/*.jsonl` file and parse the
  last `response`/`modelState` mutations — high fragility.

## Empirical run

`node spikes/copilot-chat/run.mjs` (installed Code 1.148.0, temp profile, temp
workspace): 425 chat commands; `GitHub.copilot-chat` was **not loaded** in the
fresh profile (not signed in / chat not set up), so no `copilotcli` session type
and no model; `chat.newChat`, `chat.open {partial, agent, attachFiles}` and
`chat.export <uri>` ran without error and returned `undefined`; export wrote an
empty session; `vscode.open` on a `vscode-chat-session://local/…` URI opened a
"Chat" editor tab. No request was sent to any model.

---

## Recommendation

A setting `agentdesk.copilotChatUi: 'agentdesk' | 'copilot'` (Copilot provider
only) is **feasible as a launcher + organiser, not as a full replacement**.

**Reliable (command-level, low–medium fragility):**
1. *Start with context.* `workbench.action.chat.newChat`, then
   `workbench.action.chat.open { query: <item context prompt>, mode: 'agent',
   attachFiles: [<vault context files>, <handoff.md>], isPartialQuery }`.
   Default `isPartialQuery: true` (user presses Enter; no surprise premium
   request); optional auto-send. Optional `modelSelector` from AgentDesk's
   model setting.
2. *Linked stub entry.* Same as S-42: a `kind: external`,
   `externalAgent: vscode-copilot-chat` stub in the item's `sessions/`, so the
   board, Today, item panel and tree show "a chat happened here".
3. *Clicking the entry:* if the stub has a captured `copilotSessionId` (below),
   `vscode.open(vscode-chat-session://local/<b64url(id)>)`; else a notice with
   "Show Chats" (`focusAgentSessionsViewer`) and "Start Again".

**Lost vs. AgentDesk's own chat:** full-text search and catalog of turns,
automatic handoff summary at Wrap Up, files-touched list, live status/badge,
token/cost info, vault-leak flags on outgoing messages (AgentDesk never sees
what the user types into Copilot Chat), working in a worktree that isn't open,
per-turn persistence into the vault.

**Workarounds (ratings: fragility):**
| workaround | gives | fragility |
|---|---|---|
| git diff of the item's cwd at Wrap Up / on stub open | files touched, change summary | low (pure git) |
| `blockOnResponse` on the first send | "running"/"needs approval" for the first turn | medium (undocumented arg) |
| capture session id: newest `…/workspaceStorage/<wsid>/chatSessions/*.jsonl` after the first send (path derived from `context.storageUri`) | reopen exact chat | medium–high |
| `workbench.action.chat.export <uri>` after focusing the chat, at Wrap Up | transcript → vault (search, handoff, leak scan after the fact) | medium (focus-dependent) |
| parse/watch `chatSessions/*.jsonl` | transcript + status | high (internal format, changed recently) |
| `previousRequests` seeding | carry an earlier handoff as fake history | medium |

**Rough slice outline:**
1. **S-a Setting + launcher:** `agentdesk.copilotChatUi` (enum, default
   `agentdesk`); when `copilot`, "New chat" on an item opens Copilot Chat with the
   item context prompt + attached context files (partial query), records the
   external stub; reuse S-42's prompt builder/stub writer (generalise
   `externalAgent` to `vscode-copilot-chat`).
2. **S-b Reopen:** after the first send, find the new `chatSessions/<id>.jsonl`
   (sibling of `storageUri`), store `copilotSessionId` in the stub; click opens it
   via `vscode.open`; graceful fallback to the sessions view.
3. **S-c Wrap Up import:** focus + `workbench.action.chat.export` to a temp file,
   convert to AgentDesk turns (read-only, `kind: external-imported`), run leak
   flags and handoff generation on it; git diff for files touched.
4. **S-d (optional) Status:** `blockOnResponse` for the first turn; optional
   jsonl watcher behind a hidden setting, off by default.

Keep the AgentDesk webview as default; the Copilot UI mode is best labelled
"open in Copilot Chat (AgentDesk keeps the context, not the transcript)".
