# Provider event streams (S-00 spike notes)

Recorded 2026-11-28 on Windows 11, Node 24.13. Input for `src/providers/types.ts` (S-05) and the session transcript format (S-19).

## What ran

| | `@github/copilot-sdk` | `@anthropic-ai/claude-agent-sdk` |
|---|---|---|
| Version (exact pin in `spikes/package.json`) | 1.0.34 (bundled runtime reports `copilotVersion` 1.0.112) | 0.3.332, run against the user's `claude` CLI 2.1.273 (`pathToClaudeCodeExecutable`) |
| Script | `spikes/copilot-sdk-hello.mjs` | `spikes/claude-agent-sdk-hello.mjs` |
| Raw log (not committed) | `spikes/out/copilot.jsonl` (667 lines) | `spikes/out/claude.jsonl` (257 lines) |
| Auth used | `authType: "gh-cli"`: the `gh` CLI's GitHub login, no Copilot CLI install | `claude auth status`: claude.ai login (Pro) |
| Model | none chosen → `auto`; Copilot Fusion picked `mai-code-2-flash` | `haiku` → `claude-haiku-4-5-20251001` |
| Phases observed | main prompt, resume, abort, error (unknown model), plus a probe asking for Claude models | main prompt, resume, abort (`AbortController`), interrupt (`q.interrupt()`), error (unknown model) |
| Cost | about 3 premium requests | about $0.11 over two full runs |

Both scripts build a fresh scratch git repo under `%TEMP%` with `notes.txt` (`status: draft`) and send the same prompt: read `notes.txt`, change `status: draft` to `status: reviewed` with the file-edit tool, run `git status --short`, and answer in one sentence. Each log line is `{t, phase, kind, …}`. `kind: "sdk"` holds the raw SDK event or message, plus `fileEdited`: whether the edit was already on disk when the event arrived. `kind: "spike"` is what the script itself saw (permission callbacks, thrown errors, model lists).

### Findings that change the plan

1. **No separate Copilot CLI install is needed.** `@github/copilot-sdk` pulls in `@github/copilot-sdk-win32-x64`, which contains the whole runtime, and the README says starting the SDK downloads nothing. `COPILOT_CLI_PATH` overrides it. Auth fell back to the `gh` CLI login (`getAuthStatus()` → `{isAuthenticated: true, authType: "gh-cli"}`). S-35's `isAvailable()` should be `client.start()` + `getAuthStatus().isAuthenticated`, not "is `copilot` on PATH". The bundled runtime means one platform package per OS, and the `.vsix` gets bigger.
2. **`@github/copilot-sdk` is deprecated.** npm prints *"Deprecated: migrate to @microsoft/copilot-sdk"* (current version 2.0.4, with a v2 breaking-changes doc). S-35 has to choose: pin 1.0.34 (works today) or move to `@microsoft/copilot-sdk` 2.x and re-check this table.
3. **For this account, Copilot offers no Claude models, and no explicit models at all.** `listModels()` and `rpc.models.list()` returned `models: []`. Only the `auto` tiers came back (`balance` enabled; Fusion `high`/`max` show `user_not_eligible`, "not available for the user's Copilot plan"). `createSession({model: "claude-haiku-4.5"})` and `"claude-sonnet-5"` both failed at first send with `session.error {errorType: "query", message: 'Model "claude-haiku-4.5" is not available.'}`. `rpc.models.getBuiltInCatalog()` does list many `claude-*` ids, but that is the runtime's static catalog, not what the plan allows. **The "Claude on a Copilot plan" assumption fails on this plan.** S-35's model picker must handle an empty list plus `auto`, and must never offer catalog ids.
4. **Read-only shell commands never ask for permission in either SDK.** `git status --short` ran without a prompt: Claude classes it read-only, and Copilot's shell permission never fired. Writes made through a shell can't be gated by the permission callback alone, which confirms the S-24 per-turn `git status` check.
5. **The shell tool name isn't stable.** Claude called `PowerShell` in run 1 and `Bash` in run 2, on the same prompt and machine. Copilot calls it `powershell`. Classify tools by kind, not by exact name.

## Copilot SDK (`@github/copilot-sdk` 1.0.34)

API shape: `new CopilotClient(opts)` → `await client.start()` → `client.createSession({model, streaming: true, workingDirectory, onPermissionRequest})` → `session.on(handler)` gets every `SessionEvent` (`{id, parentId, timestamp, type, data, ephemeral?, agentId?}`) → `session.send({prompt})` (resolves with the message id as soon as the message is queued) → the turn ends at `session.idle`. Events with `ephemeral: true` aren't written to the runtime's own session log. The stream is noisy: 667 events for four short turns, many of them `model.*` telemetry events missing from the typed union (`model.turn_started`, `model.telemetry`, `model.captured_assignment_context`, …). **The provider must map an allow-list of event types and drop the rest.**

| Concern | How it is reported (observed unless marked) |
|---|---|
| Text deltas | `assistant.message_start {messageId, phase: "commentary" \| "final_answer"}`, then `assistant.message_delta {messageId, deltaContent}` (ephemeral), then `assistant.message {messageId, content, toolRequests[], model}`. The final event always comes, streaming or not. `assistant.reasoning_delta {reasoningId, deltaContent}` / `assistant.reasoning` carry reasoning text. `assistant.streaming_delta` (220 of them) is a byte-progress signal, not text: ignore it. Turn steps are bracketed by `assistant.turn_start {turnId}` / `assistant.turn_end`. |
| Tool call and result | `assistant.tool_call_delta {toolCallId, toolName, inputDelta}` streams the arguments. Then `tool.execution_start {toolCallId, toolName, arguments, toolTitle, shellToolInfo?}`, then `tool.execution_complete {toolCallId, success, result: {content, detailedContent?}, error?, fileEdits?, shellExecution?}`. A denied call ends with `success: false, error.message: "The user rejected this tool call. User feedback: …"`. Tool names seen: `view`, `glob`, `apply_patch`, `powershell`. Several calls can run in parallel (view + glob came in one step). |
| Permission request | `onPermissionRequest(request, invocation)` is called, and `permission.requested {requestId, permissionRequest}` / `permission.completed {requestId, toolCallId, result: {kind: "approved" \| "denied-interactively-by-user"}}` are emitted as events. `request.kind`: `read` \| `write` \| `shell` \| `url` \| `mcp` \| `custom-tool` \| `memory` \| `hook` \| …. Reads ask too (`view`, `glob` with `path`). The handler may return a promise, so an inline UI prompt can await the user. Decisions: `approve-once`, `approve-for-session`, `approve-for-location`, `approve-permanently`, `reject {feedback}`, `user-not-available`, `no-result`. `canOfferSessionApproval` says whether "Always" can be shown. Shell requests (from types, not observed) carry `fullCommandText`, `commands[].readOnly`, `possiblePaths`, `hasWriteFileRedirection`. |
| File edit (before / after) | **Both.** *Before:* the `write` permission request has `fileName`, `intention`, a unified `diff`, `newFileContents`, and `fileEdits[{before: {path, content}, after: {path, content}}]`. The file was unchanged on disk when the handler ran (`fileAlreadyEdited: false`). *After:* `tool.execution_complete.fileEdits [{path, kind: "edit"}]` plus `result.detailedContent` (the diff). Under `approve-for-session` later writes won't ask, so the after-event is the only reliable source. `session.workspace_file_changed` (from types) covers the session's own workspace folder only, not the repo. |
| Shell command | `tool.execution_start {toolName: "powershell", arguments: {command, description}, shellToolInfo: {possiblePaths, hasWriteFileRedirection}}`, then `tool.shell_output {stream: "stdout", text, sequence}` and `tool.execution_partial_result {partialOutput}` (live output), then `tool.execution_complete {shellExecution: {exitCode}, result.content}`. `sandbox.decision` reports that Windows has no sandbox backend (`backend: "unsupported"`). |
| Session id and resume | `session.sessionId` exists right after `createSession()`. A custom `sessionId` can be passed in. The first event is `session.start {sessionId, copilotVersion, context: {cwd, gitRoot, branch}}`. The runtime keeps state in `~/.copilot/session-state/<id>/`. `client.resumeSession(id, config)` returned the **same id** and emitted `session.resume`, and the model remembered the earlier turn ("reviewed"). Handlers (`onPermissionRequest`, tools, hooks) must be passed again on resume. `listSessions()` / `deleteSession()` exist. `session.title_changed` gives an auto title (the first prompt, truncated). |
| Abort | `session.abort()` resolved in ~45 ms. Events: `abort {reason: "user_initiated"}`, `session.info {infoType: "cancellation"}`, `agent.interrupted {cancelPhase: "mid_stream"}`, `assistant.turn_end`, `session.idle {aborted: true}`. The session stays usable. |
| Error | Unknown model: `createSession` succeeds, `send()` resolves, then `session.error {errorType: "query", message}` arrives about 60 ms later. Nothing throws. The script stopped listening at `session.error`, so it didn't record whether a `session.idle` follows. Treat `session.error` as the end of the turn. `session.warning` and `model.call_failure` exist in the types (not observed). |
| Models offered | `listModels()` returns `ModelInfo {id, name, provider?, capabilities, policy?, billing?, supportedReasoningEfforts?}`. **This account got `[]`.** Only `auto` (Fusion) worked, picking `mai-code-2-flash`. The pick is reported in `session.auto_mode_resolved {chosenModel, selectionReason}` and `session.model_change {newModel: "auto"}`. No Claude models (see Findings 3). |
| Usage | `assistant.usage` / `session.usage_info` per call; `session.usage_checkpoint {totalPremiumRequests, totalNanoAiu}` at idle. |

## Claude Agent SDK (`@anthropic-ai/claude-agent-sdk` 0.3.332)

API shape: `query({prompt, options})` returns an async iterator of `SDKMessage`, plus control methods (`interrupt()`, `supportedModels()`, `setPermissionMode()`, …). Options used: `cwd`, `pathToClaudeCodeExecutable`, `model`, `includePartialMessages: true`, `permissionMode: "default"`, `settingSources: []` (so user allow rules don't hide prompts), `canUseTool`, `maxTurns`, `stderr`. Each message carries `session_id` and `uuid`. Each complete content block arrives as its own `assistant` message (thinking, text and tool_use are separate messages).

| Concern | How it is reported (observed unless marked) |
|---|---|
| Text deltas | Only with `includePartialMessages`: `stream_event {event: content_block_delta {delta: {type: "text_delta", text}}}` (raw Anthropic stream events: `message_start`, `content_block_start/delta/stop`, `message_stop`). Then the full block as `assistant {message: {content: [{type: "text", text}]}}`. Thinking blocks arrive with empty `thinking` and only a `signature` (redacted); `system/thinking_tokens {estimated_tokens}` gives progress only. |
| Tool call and result | `assistant` with `content: [{type: "tool_use", id, name, input}]`, then `user` with `content: [{type: "tool_result", tool_use_id, content, is_error?}]` and a structured `tool_use_result` (Edit: `{filePath, oldString, newString, originalFile, structuredPatch}`; Bash: `{stdout, stderr, interrupted}`). Tool names seen: `Read`, `Edit`, `Bash`, `PowerShell`. `system/task_summary {detail: "Reading notes.txt"}` gives a short status line. `tool_progress` messages exist in the types (not observed for short calls). |
| Permission request | `canUseTool(toolName, input, {signal, suggestions, toolUseID, requestId, displayName, description, title?, blockedPath?, decisionReason?})` must return `{behavior: "allow", updatedInput?, updatedPermissions?}` or `{behavior: "deny", message, interrupt?}`. The callback is the only signal: no event goes into the message stream. Observed **only for `Edit`**. `Read` inside `cwd` and read-only `git status` were auto-allowed. `suggestions` held `[{type: "setMode", mode: "acceptEdits", destination: "session"}]`; returning them as `updatedPermissions` is the "Always" button. `result.permission_denials[]` lists denials, and `SDKPermissionDeniedMessage` reports auto-denials (from types). |
| File edit (before / after) | **Before only while a prompt is needed:** `canUseTool("Edit", {file_path, old_string, new_string})` ran with the file unchanged on disk. No full diff, but the input is enough to build one. Under `acceptEdits` / "Always" no callback runs (from types). **After, always:** the `user` tool_result message has `tool_use_result.originalFile` (full before-content) and `structuredPatch` hunks, and the file was already changed when it arrived. `PreToolUse` / `PostToolUse` hooks exist (from types, not tried) and would give a before-signal with no prompt. |
| Shell command | `tool_use {name: "Bash" \| "PowerShell", input: {command, description}}`, then tool_result with `tool_use_result {stdout, stderr, interrupted}`. No exit code field was seen. No permission callback for read-only commands. |
| Session id and resume | `session_id` arrives on the first message (`system/init {session_id, model, tools[], cwd, permissionMode, claude_code_version, …}`). It can be preset with `options.sessionId`. `options.resume: id` in a new `query()` kept the **same `session_id`**, and the model remembered the edit ("reviewed"). `forkSession: true` branches instead (from types). Transcripts live under `~/.claude/projects/`. `system/post_turn_summary {status_category, status_detail}` gives a one-line summary per turn, a candidate for auto-titles and handoff. |
| Abort | Two ways. (a) `options.abortController.abort()` on the first delta: the turn **still ran to completion** (full text, `result/success`), and then the iterator threw `Error("Operation aborted")`. That's no use as a stop button. (b) `q.interrupt()` in streaming-input mode (prompt given as an async iterable): resolved in 2 ms with `{still_queued: []}`. Output stopped after "1 2 3". The stream then sent `user "[Request interrupted by user]"` and `result {subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming"}`, and **the iterator then threw** `"Claude Code returned an error result: …"`. Map that throw to `done(aborted)`, not to an error. **S-38 should use streaming-input mode and `interrupt()`.** |
| Error | Unknown model: `assistant {error: "model_not_found", content: [text explaining]}`, then `result {subtype: "success", is_error: true, api_error_status: 404, terminal_reason: "api_error"}`, then the iterator throws. The CLI's stderr printed `[claude-code:unrecognized_model]`. The `SDKAssistantMessageError` codes are `authentication_failed`, `billing_error`, `rate_limit`, `overloaded`, `model_not_found`, `server_error`, `max_output_tokens`, …. Don't rely on `result.subtype` alone: check `is_error`. |
| Models offered | `q.supportedModels()` → `[{value, resolvedModel, displayName, description, supportsEffort, …}]`: `default` (= `claude-sonnet-5`), `sonnet` (= `claude-sonnet-5`), `claude-fable-5-2[1m]`, `opus` (= `claude-opus-5`), `haiku` (= `claude-haiku-4-5-20251001`). Store `resolvedModel` in the transcript, and the alias as the user's choice. |
| Usage | `result {total_cost_usd, usage, modelUsage, num_turns, duration_ms}`; `rate_limit_event {rate_limit_info: {status, unifiedWindows}}`, useful for the billing badge (S-37). |

## `vscode.lm` (for comparison; from the VS Code API, not recorded in S-00)

| Concern | How it is reported |
|---|---|
| Text deltas | `response.stream` yields `LanguageModelTextPart {value}` (or `response.text` for strings only). |
| Tool call and result | `LanguageModelToolCallPart {callId, name, input}` in the stream. **AgentDesk runs the tool** and sends the next request with `LanguageModelToolResultPart`. |
| Permission request | None from the API. AgentDesk's own loop (S-22) creates it before running a tool. |
| File edit | None from the API. AgentDesk's loop applies a `WorkspaceEdit` after approval, so before/after content is known exactly. |
| Shell command | Not in the minimal loop (spec §4.1: read, list, search, propose edit). |
| Session id and resume | None. AgentDesk generates the id and resends the history from the transcript every request. |
| Abort | `CancellationTokenSource.cancel()` on the request token. |
| Error | `LanguageModelError` with `code` `NoPermissions` / `Blocked` / `NotFound` (+ generic errors). |
| Models offered | `vscode.lm.selectChatModels({vendor: "copilot"})` → `{id, family, name, maxInputTokens}`. |

## Proposed `AgentSession` event union (for S-05)

Design rules taken from the recordings:

- The provider gets the session id, and does so early (Copilot: after create; Claude: first message; `vscode.lm`: AgentDesk mints it). So `startSession()` resolves only after the id is known.
- Permissions are a **request / response pair**: the SDK callbacks are async, so the provider holds the pending promise, emits `permission`, and waits for `session.respond(requestId, decision)`.
- File edits are reported in two phases. `proposed` comes from a permission request or from the AgentDesk loop and may be missing. `applied` is always sent, after the write, with the before-content when the SDK gives it (both do). Files touched (S-23) keys off `applied`. `git HEAD` stays the fallback baseline for shell writes (S-24).
- A tool's kind is classified once in the provider (`read | edit | shell | search | web | mcp | other`), so the UI never matches on `Bash` vs `PowerShell` vs `powershell`.
- Deltas carry a `messageId`, and a final `message` event carries the authoritative text. The webview replaces the streamed text with the final text.
- Telemetry, MCP, skill and status noise isn't in the union. The provider drops it, except for one optional `status` line.

```ts
export type ToolKind = 'read' | 'edit' | 'shell' | 'search' | 'web' | 'mcp' | 'other';
export type PermissionDecision = 'allow' | 'allowAlways' | 'deny';

export type AgentEvent =
  | { type: 'session'; sessionId: string; model?: string; resumed: boolean }
  | { type: 'turnStart'; turnId: string }
  | { type: 'textDelta'; messageId: string; text: string }
  | { type: 'reasoningDelta'; messageId: string; text: string }
  | { type: 'message'; messageId: string; text: string }                // final text of one assistant message
  | { type: 'toolCall'; callId: string; tool: string; kind: ToolKind; title: string; input: unknown }
  | { type: 'toolOutput'; callId: string; stream: 'stdout' | 'stderr'; text: string } // live shell output
  | { type: 'toolResult'; callId: string; ok: boolean; output: string; error?: string; exitCode?: number }
  | { type: 'permission'; requestId: string; callId?: string; kind: ToolKind; title: string;
      detail?: string; path?: string; command?: string; diff?: string; canAlwaysAllow: boolean }
  | { type: 'permissionResolved'; requestId: string; decision: PermissionDecision; by: 'user' | 'rule' }
  | { type: 'fileEdit'; callId?: string; path: string; op: 'create' | 'edit' | 'delete';
      phase: 'proposed' | 'applied'; before?: string; after?: string; diff?: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number; premiumRequests?: number }
  | { type: 'status'; text: string }                                    // transient, never persisted
  | { type: 'done'; reason: 'completed' | 'aborted' | 'maxTurns'; text?: string }
  | { type: 'error'; code: 'auth' | 'modelNotFound' | 'rateLimit' | 'billing' | 'network' | 'unknown';
      message: string; retryable: boolean };

export interface AgentSession {
  readonly sessionId: string;
  readonly events: Event<AgentEvent>;          // vscode.Event-like
  send(prompt: string, attachments?: string[]): Promise<void>;  // resolves at done/error
  respond(requestId: string, decision: PermissionDecision, feedback?: string): void;
  abort(): Promise<void>;                      // Copilot: session.abort(); Claude: q.interrupt(); lm: token.cancel()
  dispose(): Promise<void>;                    // Copilot: disconnect(); Claude: end input iterable
}
```

Mapping summary:

| `AgentEvent` | Copilot | Claude | `vscode.lm` |
|---|---|---|---|
| `session` | `session.start` / `session.resume` | `system/init` | minted by AgentDesk |
| `textDelta` / `message` | `assistant.message_delta` / `assistant.message` | `stream_event text_delta` / `assistant` text block | `LanguageModelTextPart` / end of stream |
| `toolCall` / `toolResult` | `tool.execution_start` / `tool.execution_complete` | `assistant` tool_use / `user` tool_result | `LanguageModelToolCallPart` / AgentDesk's own run |
| `toolOutput` | `tool.shell_output` | (`tool_progress`, from types) | — |
| `permission` (+ `respond`) | `onPermissionRequest` | `canUseTool` | AgentDesk's loop |
| `fileEdit proposed` | `write` permission request (`fileEdits`, `diff`) | `canUseTool("Edit"/"Write", input)` | AgentDesk's loop |
| `fileEdit applied` | `tool.execution_complete.fileEdits` + `detailedContent` | tool_result `tool_use_result` (`originalFile`, `structuredPatch`) | after `WorkspaceEdit` |
| `done` | `session.idle` (`aborted` flag) | `result` (`terminal_reason`), and catch the throw that follows an interrupt | end of stream / cancellation |
| `error` | `session.error` | `assistant.error` + `result.is_error`, or the iterator throwing | `LanguageModelError` |

## Proposed transcript turn kinds (for S-19)

Persisted at turn end (rule 6 of "Performance"). Deltas, `status` and `usage` stay in memory except for a per-turn usage total. Each kind is one HTML-comment-marked block in the session markdown. Tool output is stored in full and indexed (as decided in the plan).

| Kind | Fields | Comes from |
|---|---|---|
| `user` | text, attachments[] | `send()` |
| `assistant` | text, model (resolved id), reasoning? (optional, collapsed) | `message` |
| `tool` | callId, tool, kind, title, input (JSON), ok, output, error? | `toolCall` + `toolResult` |
| `shell` | callId, command, cwd?, exitCode?, output | `toolCall`/`toolResult` with `kind: 'shell'`. A kind of its own because S-24 and search treat commands specially. |
| `fileEdit` | callId?, path, op, diff (always stored as a unified diff, even when the SDK gives before/after text) | `fileEdit` with `phase: 'applied'` |
| `permission` | requestId, kind, title, path?/command?, decision, by | `permission` + `permissionResolved` |
| `notice` | level (`info` \| `warning` \| `error`), code?, text | `error`, abort (`done` with `aborted`), resume marker, model switch, auto-model pick (`session.auto_mode_resolved`) |

Front-matter additions this implies for S-19: `providerSessionId` (the SDK's id, which equals AgentDesk's for Copilot/Claude and is absent for `vscode.lm`), `billing` (S-37), and `model` as the resolved id, with the user's alias (`auto`, `haiku`) kept separately.

## Open questions for later slices

- S-35: pin `@github/copilot-sdk` 1.0.34 or move to `@microsoft/copilot-sdk` 2.x (Findings 2)? The bundled runtime also needs per-platform `.vsix` packaging, or a runtime fetch, for S-43.
- S-35/S-42: with no Claude models on this plan, the Copilot-route Claude option has to be hidden based on `listModels()`, and the S-42 escape hatch matters more.
- S-38: use streaming-input mode throughout (needed for `interrupt()`, and it also allows mid-turn `setPermissionMode` for "Always allow edits").
- S-22/S-36/S-38: Copilot asks permission for reads, Claude doesn't (inside `cwd`). Decide whether AgentDesk auto-approves `read` inside the worktree and the vault `context/` folder, so the two providers behave the same.

## S-35: what changed with `@microsoft/copilot-sdk` 2.0.4

S-35 moved from the deprecated `@github/copilot-sdk` 1.0.34 to `@microsoft/copilot-sdk` 2.0.4 (exact pin; bundled runtime `copilotVersion` 1.0.117). Re-checked on this machine against the installed README and `.d.ts`:

- `new CopilotClient({ mode: 'coding-agent', runtime })`: `mode` is now required, and the default runtime is **in-process** (native `runtime.node` loaded through `koffi`). AgentDesk uses `RuntimeConnection.forSpawnedStdio()` instead, so the runtime is a child process (`copilot-runtime.exe`) that can't crash the extension host. `client.stop()` ends it (measured: gone within ~0.3 s); it also exits by itself when its parent dies (stdin closes), checked by killing the parent with `process.exit`.
- Auth is unchanged: `getAuthStatus()` → `{ isAuthenticated: true, authType: 'gh-cli', login }` here; with no login it answers `{ isAuthenticated: false, statusMessage: 'Not authenticated' }` in ~60 ms. Start + auth took ~0.2–0.8 s, inside the 3 s fallback budget. The first start copies the runtime to `%LOCALAPPDATA%` (cache), which can take longer once.
- Session options moved into groups: `events: { streaming, onEvent }` (register `onEvent` so `session.start` / the startup `session.model_change` aren't missed), `permissions: { mode: 'manual', onRequest }`, `systemMessage: { mode: 'append', content }`, `github: { telemetryEnabled: false }`. `COPILOT_TELEMETRY_DISABLED=true` in the runtime env turns off its auth telemetry.
- Event names and payloads used by S-35 are the same as in 1.x (`assistant.message_delta`, `assistant.message`, `session.idle {aborted}`, `session.error`, `session.model_change`, `session.auto_mode_resolved`). After `session.abort()` no final `assistant.message` arrives: the streamed deltas are the text.
- Models: `listModels()` still returns `[]` for this account; only `auto` works (it picked `mai-code-2-flash`). AgentDesk offers `Auto` plus whatever `listModels()` returns (policy-disabled ones left out). Claude models through the Copilot plan remain unverified here.
- `resumeSession(unknownId)` rejects with "Session not found"; AgentDesk then starts a new SDK session with the saved turns in its system message.
- Packaging: the SDK can't be bundled (it locates `@microsoft/copilot-sdk-<platform>` in `node_modules`), so esbuild keeps it external and `vsce package` now runs with dependencies; `.vscodeignore` allow-lists the SDK, its platform package and its deps (`koffi`, `lossless-json`, `vscode-jsonrpc`, `zod`). The win32-x64 `.vsix` is ~86 MB (platform package ~208 MB unpacked). Each OS only installs its own platform package, so a `.vsix` built on one OS runs the SDK only there; per-target packages (`vsce package --target`) are S-43.

## S-36: tools, permissions, files touched and resume (`@microsoft/copilot-sdk` 2.0.4)

Re-checked against `dist/generated/session-events.d.ts` (`PermissionRequest*`, `ToolExecution*Data`) and `dist/generated/rpc.d.ts` (`PermissionDecision`):

- **Permission requests** are a union on `kind`: `shell {fullCommandText, intention, commands[{identifier, readOnly}], possiblePaths, hasWriteFileRedirection, canOfferSessionApproval, warning?}`, `write {fileName, intention, diff, fileEdits?[{before?: {path, content}, after?: {path, content}}], newFileContents?, canOfferSessionApproval}`, `read {path, intention}`, `mcp {serverName, toolName, toolTitle, args, readOnly}`, `url {url, intention}`, `custom-tool`, `memory`, `hook`, `extension-management`, `extension-launch`, `extension-env-access`, `workflow`. All may carry `toolCallId`, `managedApprovalRequired` and sandbox-bypass fields.
- **Answers**: `approve-once`, `approve-for-session {approval?}`, `approve-for-location`, `approve-permanently`, `reject {feedback}`, `user-not-available`, `no-result`; the handler may return a promise. AgentDesk always answers `approve-once` (or `reject`): "Always" is AgentDesk's own per-kind session rule (PermissionBroker), so the SDK asks again for every later request and each one passes the vault flaggers. Location and permanent approvals are never used.
- **Mapping** (`permissionPolicy.ts`): reads inside the session folder and the context folders → approved by rule; other reads, writes, shell, url, mcp, custom-tool → inline prompt; memory/hook/extension/workflow/unknown → rejected by rule. `managedApprovalRequired` → always prompted, flagged. A write's `fileEdits` paths and a shell request's `possiblePaths` (resolved against cwd) go to the flaggers as `paths`, the command text as `command`, the planned contents as `content`.
- **Tools** (`eventMapper.ts`): `tool.execution_start {toolCallId, toolName, arguments, toolTitle?, shellToolInfo?, mcpServerName?, readOnly?}` → `toolCall`; kind from `shellToolInfo` / MCP server / the call's permission request kind, then a built-in name table, then `readOnly`. `tool.shell_output {toolCallId, text, stream?: stdout|stderr|terminal}` → `toolOutput`. `tool.execution_complete {success, result {content, detailedContent?}, error?, shellExecution? {exitCode}, fileEdits? [{path, kind: create|edit|delete}]}` → `toolResult` (+ `fileEdit applied` per file).
- **Files touched**: an approved write's planned before-content is kept per tool call and put on the applied `fileEdit` (pre-edit snapshot, source `edit`). A write reported only by `execution_complete.fileEdits` (no request seen) has no before-content: files touched takes `git HEAD` (`core/git/headBaseline.ts`, source `git`, diff title "git HEAD ↔ now"), and S-24's per-turn git check still looks at it (vault-copy notice); entries are deduped by path. Shell writes are found by the per-turn check only.
- **Resume**: the front-matter's `providerSessionId` is the SDK session id (written once known). Reopen → `resumeSession(providerSessionId ?? sessionId)`; "Session not found" → a new SDK session with the transcript in the system message, a `replayed` notice, and its id becomes the new `providerSessionId`.

## S-37: Claude Code provider (`@anthropic-ai/claude-agent-sdk` 0.3.332)

Re-checked against the installed `sdk.d.ts` (same version as S-00) and one manual run on `haiku` (CLI 2.1.273, about $0.004):

- **Packaging**: the SDK is a devDependency. esbuild bundles only its JS into `dist/claudeAgentSdk.js` (CJS, `import.meta.url` defined from `__filename`), loaded on the first Claude session. Its per-platform CLI package (`@anthropic-ai/claude-agent-sdk-<platform>`) is never bundled or shipped (`npx vsce ls` lists only `dist/claudeAgentSdk.js`); `pathToClaudeCodeExecutable` always names the user's CLI.
- **Availability** (`availability.ts`): `claude(.exe)` on PATH or at `~/.local/bin`, `~/.claude/local`, npm's global `@anthropic-ai/claude-code/bin`, Homebrew; `claude --version` ≥ 2.1.261 (the SDK has no version constant; its option docs name 2.1.261 as the first CLI that knows all its launch options); `claude auth status --json` → `loggedIn: true` (local, ~0.4 s, no model call). Cached 10 min when good, 30 s when not.
- **Session id**: the first query presets `sessionId` (a fresh UUID = the AgentDesk session id = `providerSessionId`), so the id is known before the CLI starts. The CLI process starts at the first message, not when the panel opens.
- **Streaming input + interrupt**: measured again: `interrupt()` stopped output within ~15 ms; then `result {error_during_execution, terminal_reason: aborted_streaming}` and the iterator throws. The query is then over, so the provider closes it, and the next message starts a new query with `resume: <id>` (the model remembered the turn). One CLI process per live query; `close()` on Stop's error/abort result, panel close and deactivation; after dispose no new `claude.exe` remained (tasklist).
- **Models**: `listModels()` returns the aliases (`default`, `sonnet`, `opus`, `haiku`, `claude-fable-5-2[1m]`) without starting the CLI; `default` is not passed to the SDK. The `session` event reports the chosen alias (the transcript's `model`); the resolved id (`system/init.model`) goes to the output channel.
- **Tools (until S-38)**: `canUseTool` allows `Read`/`Glob`/`Grep`/`LS` inside the cwd and the context folders (`additionalDirectories`) and denies everything else with a message to the model. `settingSources: []`, so the user's allow rules don't apply. Read-only shell commands can still run without a callback (S-00 finding 4).
- **Billing**: every new session's front-matter gets `billing: copilot | anthropic` from its provider; older files infer it from `provider` ("(inferred)", not written back). The registry never falls back onto Claude Code (another bill).

## S-38: Claude Code tools, permissions, files touched and resume (`@anthropic-ai/claude-agent-sdk` 0.3.332)

Re-checked against `sdk.d.ts` / `sdk-tools.d.ts` and one manual run on `haiku` (CLI 2.1.273, about $0.03: one Edit through the prompt, then a resume check):

- **Permissions** (`claudePermissionPolicy.ts`): `canUseTool(toolName, input, {signal, toolUseID, blockedPath, decisionReason, suppressAlwaysAllowRule, …})` is classified by kind (`claudeToolKind`: Edit/Write/MultiEdit/NotebookEdit = edit, Bash/PowerShell/… = shell, Read = read, Glob/Grep = search, WebFetch/WebSearch = web, `mcp__*` = mcp, else other). Reads and searches inside the cwd and the context folders (`additionalDirectories`) are allowed by rule; everything else is an inline prompt through the session's `PermissionBroker`, which the callback awaits. Answers are `{behavior: 'allow', updatedInput: input}` or `{behavior: 'deny', message}`; `updatedPermissions` is never sent, so "Always" stays AgentDesk's per-kind session rule and every request still passes the vault flaggers. `suppressAlwaysAllowRule` hides "Always"; `blockedPath` goes to the flaggers as `paths`; Stop, the call's `signal` and dispose deny pending prompts. Observed: the CLI sent `tool_use` first and then called `canUseTool("Edit")` with the file unchanged; `Read` inside the cwd was allowed by the CLI without a callback.
- **Pre-edit snapshot**: for an edit the policy reads the file before asking and builds the prompt's diff from it and the tool input (Edit `old_string`/`new_string`/`replace_all`, Write `content`, MultiEdit `edits`); after Approve the snapshot is handed to the mapper by `toolUseID`.
- **Tools** (`claudeEventMapper.ts`): top-level `assistant` `tool_use` blocks → `toolCall` (shell kind → a `shell` transcript turn); `user` `tool_result` blocks → `toolResult` (full text, `is_error` → `ok: false`). A successful edit-kind call → `fileEdit applied` with the snapshot as `before` and `after` from `tool_use_result` (Write `content`, NotebookEdit `updated_file`) or the planned content. Without a snapshot (Claude wrote without asking) there is no `before`: files touched takes `git HEAD` and the diff is the result's `structuredPatch`; S-24's per-turn check still looks at the file. `staged: true` results report no edit. With several tool results in one `user` message, `tool_use_result` is not attributed.
- **Resume** (`claudeResume.ts`): the SDK's `getSessionInfo(id, {dir: cwd})` (bundled in `dist/claudeAgentSdk.js` next to `query`) says whether Claude knows the session in this cwd → `resume`. Known only under another cwd → warning notice `cwdChanged` and a new Claude session with the transcript in the appended system prompt. Unknown → the same replay with an info notice `replayed` (no saved turns: a fresh start under the same id). A replay's new id becomes `providerSessionId` (the chat syncs it into the front-matter on the next event). If the lookup fails, the provider resumes and falls back to the replay (once, resending the message) when the CLI answers "No conversation found" before `system/init`. No front-matter field was added: the cwd Claude recorded comes from `getSessionInfo`.

## Context window meter (`context` event)

`{ type: 'context', usedTokens, limitTokens, categories?: {id, name, tokens}[] }`: how full the model's context window is. Latest value wins; not a transcript turn. The chat (`src/ui/chat/contextUsage.ts`) posts it to the header meter (ring + percent, breakdown popover) and keeps a compact `context: { used, limit }` in the front-matter (no categories), so a reopened session shows the percentage at once. A figure that arrives after the turn ended triggers one more save.

- **Claude Code** (`claudeProvider.ts`, `claudeEventMapper.ts`): after each `result`, while the query is still live, `query.getContextUsage({ detail: 'summary' })` (`SDKControlGetContextUsageResponse`: `totalTokens`, `maxTokens`, `categories[] {id, name, tokens, kind}`). Zero-token rows and `kind: 'deferred'` rows (tool schemas outside the window) are dropped; `free_space` and `autocompact_buffer` stay their own rows. When the call fails or the query is over (error, Stop): the result's `usage` (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`) against `modelUsage[<init model>].contextWindow`, no breakdown. That `usage` sums the turn's API calls, so the fallback can read high on a turn with many tool calls. The `usage` event still maps `input_tokens` only.
- **Copilot SDK** (`copilotSdk/eventMapper.ts`): `session.usage_info` (`UsageInfoData`: `currentTokens`, `tokenLimit`, `systemTokens?`, `toolDefinitionsTokens?`, `conversationTokens?`) → System prompt / System tools / Messages, plus Free space = limit − current; sub-agent events (`agentId`) are skipped. After each turn, `session.rpc.metadata.getContextAttribution()` (experimental; the result is `{ contextAttribution?: SessionContextAttribution | null }`, buckets `systemPrompt`, `customInstructions`, `systemTools`, `mcpTools`, `messages`, `freeSpace`, `buffer`, against `limit`); on failure or `null` the `usage_info` figures stay.
- **vscode.lm** (`lmSession.ts`): a rough figure after each completed turn: the char estimate (`estimateTokens`) of the system context and the history the next request sends, against `maxInputTokens`; no breakdown, no extra `countTokens` calls. Nothing when the model reports no limit.
- **Echo**: a fake figure per turn (fixed system/tools overhead plus ~1 token per 4 characters, 200k window, with a breakdown), so the meter can be exercised in test mode.

## Modes (chat mode picker)

The message box has a mode picker (Shift+Tab cycles it): `default` (Ask before edits), `acceptEdits` (Edit automatically), `plan` (Plan mode), `bypass` (Bypass permissions). The session's mode is saved in the front-matter (`mode`, omitted for `default`); new sessions start in `agentdesk.defaultMode`. Shared code: `src/providers/modes.ts`, `src/core/agent/planGate.ts`, the chat module `src/ui/chat/modeChoice.ts`.

- **acceptEdits / bypass never reach an SDK.** Claude `acceptEdits` / `bypassPermissions` and Copilot `allow-all` would skip `canUseTool` / `onRequest`, so the vault-leak flaggers would never run. Both SDKs stay at Claude `permissionMode: 'default'` / Copilot `permissions.mode: 'manual'`; the session's `PermissionBroker.setModeRules(kinds, mode)` pre-approves `edit` (acceptEdits) or every kind (bypass). Such approvals are `permissionResolved { by: 'rule', mode }`. Flagged requests skip all rules and still prompt in every mode.
- **Plan, Claude**: `permissionMode: 'plan'` in a new query's options; `Query.setPermissionMode()` on the live one (the mode is checked again before each message; a refused switch recreates the query, which resumes). The model ends plan mode with the `ExitPlanMode` tool through `canUseTool`; `ExitPlanModeInput` in `sdk-tools.d.ts` is untyped (`[k: string]: unknown`), so the plan is read from `input.plan`, else the file named by `planFilePath` / `filePath` (not verified at runtime). Approved → `allow` with `updatedPermissions: [{type: 'setMode', mode: 'default'}]`, then `setPermissionMode('default')` once more; kept planning → `deny` with the user's feedback.
- **Plan, Copilot**: `session.rpc.mode.set({ mode: 'plan' | 'interactive' })` (@experimental; a failure is a warning notice). `interaction.onExitPlanModeRequest` gets `{summary, planContent?, actions[], recommendedAction}`; AgentDesk answers `{approved: true, selectedAction: 'interactive'}` (never autopilot) or `{approved: false, feedback}`, and after an approval sets `interactive` with `expectedMode: 'plan'` in case the runtime stayed in plan mode.
- **vscode.lm**: no plan mode (`unsupportedModes.plan`, the picker shows it disabled with the reason); the other three through the broker.
- **Events**: `planApproval {requestId, plan}` (the chat's Plan card; the session status is `needs-input`) and `planResolved {requestId, decision: approveAcceptEdits | approveDefault | keepPlanning, feedback?}`, answered with `AgentSession.respondPlan`. On approval the session switches its own mode before `planResolved`. The transcript saves the plan as an assistant turn (`**Plan**` + the plan, searchable and resent on replay) and the answer as an info notice.
