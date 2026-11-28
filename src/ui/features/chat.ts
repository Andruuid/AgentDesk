// "AgentDesk: New Session" (S-05) and "Open Session" (S-19).
// S-18: the provider comes from the registry, resolved from
// `agentdesk.defaultProvider` (copilot = vscode.lm). Test mode
// (ExtensionMode.Test, i.e. the smoke tests) always stays on echo.
// S-19: every panel gets a ChatController (thin dispatcher) with the
// SessionPersistence module; sessions are created in a work item (tree
// context) or the Inbox (palette), and saved ones reopen with their history.
// S-20: the palette uses the active work item (else the Inbox); an item
// session runs in its worktree / repo with the item's context
// (chat/sessionContext.ts) and gets the header and model picker modules
// (chat/chatHeaderInfo.ts, chat/modelChoice.ts).
// S-21: every live panel gets the status module (chat/sessionStatus.ts); a
// session live in another window opens read-only with a notice.
// S-22: every live panel gets the permissions module (chat/permissions.ts).
// S-23: every panel (read-only too) gets the files-touched module
// (chat/filesTouched.ts): chips that open diffs against pre-edit snapshots.
// S-24: every live panel gets the vault-safety module (chat/vaultSafety.ts):
// vault-leak flags on permission prompts and the per-turn git check. One
// fingerprint cache (VaultFingerprints) per window, shared by all panels.
// S-25: every live panel gets the mentions module (chat/mentions.ts):
// `@file` / `#context` suggestions and the attached files' content.
// S-26: every live panel gets the Wrap Up module (chat/wrapUp.ts); New
// Session also takes `{ itemId, fromHandoff }` (features/handoff.ts
// "Continue"): the handoff is already in the system context (itemPlace),
// the chat says so and the message box is pre-filled, nothing is sent.
// S-37: `claude-code` = Claude Code through the Claude Agent SDK and the
// user's `claude` CLI (Anthropic billing). Every session records its
// billing route at creation; the header shows it, and a reopened session
// whose provider would bill another route opens read-only.
// Provider switch / model favourites / reasoning effort: "New Session
// with…" picks the provider; until its first message a new session can
// switch provider in the header (chat/providerChoice.ts: a session on the
// other provider in the same place takes over the panel). The model picker
// shows `agentdesk.favoriteModels` first; a new session's model is the
// project's `defaultModel`, else `agentdesk.defaultModels[provider]`, else
// the provider's default. The effort slider (chat/effortChoice.ts) starts
// at `agentdesk.defaultReasoningEffort` (resume: the session's `effort`).
// Modes: the mode picker (chat/modeChoice.ts) starts at
// `agentdesk.defaultMode` (resume: the session's `mode`); the session starts
// in it.

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  billingMismatch,
  newSessionMeta,
  sessionBilling,
  sessionKind,
  type ParsedSessionFile,
  type SessionDocument,
} from '../../core/session/sessionFile';
import { historyFromTurns } from '../../core/session/transcript';
import {
  type AgentProviderId,
  favoritesFor,
  isProviderId,
  readAgentSettings,
  SETTING_KEYS,
  type AgentSettings,
} from '../../core/settings/agentSettings';
import {
  inboxSessionsDir,
  itemSessionsDir,
  pathKey,
  readSession,
  SessionFileWriter,
  type SessionEntry,
} from '../../core/vault/sessionRepo';
import { ClaudeCodeProvider } from '../../providers/claude/claudeProvider';
import { CopilotSdkProvider } from '../../providers/copilotSdk/copilotSdkProvider';
import { EchoProvider } from '../../providers/echo/echoProvider';
import { LmProvider } from '../../providers/lm/lmProvider';
import { ProviderRegistry, type ResolvedProvider } from '../../providers/registry';
import type { ItemEntry } from '../../core/vault/itemRepo';
import { updateProject } from '../../core/vault/vaultWriter';
import type { AgentProvider, AgentSession, ModelInfo, ProviderId } from '../../providers/types';
import { ChatController } from '../chat/chatController';
import { ChatHeaderModule } from '../chat/chatHeaderInfo';
import { WorkspaceInfoModule } from '../chat/workspaceInfo';
import { ContextUsageModule } from '../chat/contextUsage';
import { chooseModel, ModelChoiceModule, startPreference, toggleFavoriteList } from '../chat/modelChoice';
import { EffortChoiceModule, effortLevel, parseEffort } from '../chat/effortChoice';
import { ModeChoiceModule } from '../chat/modeChoice';
import { isAgentMode } from '../../providers/modes';
import type { AgentMode } from '../../providers/types';
import { PROVIDER_NAMES, ProviderChoiceModule, providerChoices } from '../chat/providerChoice';
import type { EffortChoice } from '../../shared/protocol/chat';
import { inboxPlace, itemPlace, type SessionPlace } from '../chat/sessionContext';
import { LastEditorTracker } from '../chat/insertAtCursor';
import { editClosedSession, historyItems, SessionPersistence } from '../chat/sessionPersistence';
import { PermissionsModule } from '../chat/permissions';
import { FilesTouchedModule } from '../chat/filesTouched';
import { openTouchedFile, snapshotStoreFor } from '../diff/snapshotContentProvider';
import { SessionStatusModule } from '../chat/sessionStatus';
import { VaultSafetyModule } from '../chat/vaultSafety';
import { MentionsModule } from '../chat/mentions';
import { WrapUpModule } from '../chat/wrapUp';
import { findCwdFiles } from '../chat/fileSearch';
import { runGit } from '../../core/git/gitExec';
import { headBaselineOf } from '../../core/git/headBaseline';
import { VaultFingerprints } from '../../core/safety/vaultFingerprints';
import { contextDir } from '../../core/vault/contextRepo';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ArchivedSessionNode } from '../tree/nodes/archiveNode';
import { InboxNode } from '../tree/nodes/inboxNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import { OPEN_EXTERNAL_SESSION_COMMAND, OPEN_SESSION_COMMAND, SessionNode } from '../tree/nodes/sessionNode';
import { ChatPanel } from '../webviews/chatPanel';
import type { Feature, FeatureContext } from './index';
import { EDIT_PROJECT_COMMAND } from './projects';

export const NEW_SESSION_COMMAND = 'agentdesk.newSession';
/** New Session on a provider picked from a QuickPick (available ones, with their billing). */
export const NEW_SESSION_WITH_COMMAND = 'agentdesk.newSessionWith';

/** S-26: New Session in an item by id; `fromHandoff` = seeded from its handoff.md (Continue). */
export interface NewSessionRequest {
  readonly itemId: string;
  readonly fromHandoff?: boolean;
}

/** The pre-filled first message of a session continued from a handoff. */
export const CONTINUE_DRAFT = 'Continue with the next steps from the handoff.';
export { OPEN_SESSION_COMMAND };

interface Services {
  readonly ctx: FeatureContext;
  readonly registry: ProviderRegistry;
  readonly editors: LastEditorTracker;
  readonly controllers: Set<ChatController>;
  /** S-24: fingerprints of the vault's context text files, shared by all panels. */
  readonly fingerprints: VaultFingerprints;
}

let activeRegistry: ProviderRegistry | undefined;
/** The chat's provider registry (for the settings page's status and model lists); undefined before chat activated. */
export function chatProviderRegistry(): ProviderRegistry | undefined {
  return activeRegistry;
}

export const chatFeature: Feature = {
  id: 'chat',
  activate(ctx) {
    // S-35: `copilot` = the Copilot SDK first, vscode.lm as its fallback. The SDK
    // starts its runtime process only when a session needs it.
    const lm = new LmProvider();
    const sdk = new CopilotSdkProvider({ log: ctx.log, ask: (prompt, opts) => lm.ask(prompt, opts) });
    // S-37: checks the `claude` CLI on first use only; a Claude query runs only in its session.
    const claude = new ClaudeCodeProvider({ log: ctx.log });
    const s: Services = {
      ctx,
      registry: new ProviderRegistry([sdk, lm, claude, new EchoProvider()]),
      editors: new LastEditorTracker(),
      controllers: new Set(),
      fingerprints: new VaultFingerprints({ warn: (m) => ctx.log.warn(m) }),
    };
    activeRegistry = s.registry; // read by the settings page (features/settings.ts)
    ctx.extension.subscriptions.push(
      s.editors,
      vscode.commands.registerCommand(NEW_SESSION_COMMAND, (node?: AgentDeskNode | NewSessionRequest) =>
        newSession(s, node),
      ),
      vscode.commands.registerCommand(NEW_SESSION_WITH_COMMAND, async (node?: AgentDeskNode | NewSessionRequest) => {
        const id = await pickProviderId(s);
        return id ? newSession(s, node, id) : undefined;
      }),
      vscode.commands.registerCommand(OPEN_SESSION_COMMAND, (arg?: SessionNode | string, at?: { turn?: unknown }) =>
        openSession(s, arg, typeof at?.turn === 'number' && at.turn >= 0 ? Math.floor(at.turn) : undefined),
      ),
      { dispose: () => [...s.controllers].forEach((c) => c.dispose()) },
      // Stops the Copilot SDK runtime process and every Claude Code CLI process (best effort;
      // the Copilot runtime also exits with the extension host).
      { dispose: () => void Promise.all(s.registry.all().map((p) => p.dispose?.())) },
    );
  },
};

export async function selectProvider(ctx: FeatureContext, registry: ProviderRegistry): Promise<ResolvedProvider> {
  if (isTestMode(ctx)) return { provider: registry.get('echo')! };
  return registry.resolve(vscode.workspace.getConfiguration('agentdesk').get('defaultProvider'));
}

function agentSettings(): AgentSettings {
  const cfg = vscode.workspace.getConfiguration('agentdesk');
  return readAgentSettings((key) => cfg.get(key));
}

/** QuickPick of the switchable providers; unavailable ones are listed with the reason and can't be picked. */
async function pickProviderId(s: Services): Promise<AgentProviderId | 'test' | undefined> {
  // Test mode always runs on echo: no pick.
  if (isTestMode(s.ctx)) return 'test';
  const choices = await providerChoices(s.registry);
  const def = agentSettings().defaultProvider;
  const items = choices.map((c) => ({
    label: c.available ? c.label : `$(circle-slash) ${c.label}`,
    description: [
      c.billing === 'anthropic' ? 'Billed: Anthropic' : c.billing === 'copilot' ? 'Billed: Copilot plan' : '',
      c.id === def ? '(default)' : '',
    ]
      .filter(Boolean)
      .join(' '),
    detail: c.available ? undefined : c.reason,
    id: c.id,
    available: c.available,
  }));
  const picked = await vscode.window.showQuickPick(items, { title: 'AgentDesk: New Session with…' });
  if (!picked) return undefined;
  if (!picked.available) {
    void vscode.window.showWarningMessage(`AgentDesk: ${picked.detail ?? `${picked.label} is not available.`}`);
    return undefined;
  }
  return picked.id;
}

function isTestMode(ctx: FeatureContext): boolean {
  return ctx.extension.extensionMode === vscode.ExtensionMode.Test;
}

export function inboxCwd(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

/**
 * Where a session in `item` (undefined = Inbox) runs. Undefined when the
 * item's project has no repo: then "Edit Project" is offered instead.
 */
async function placeFor(ctx: FeatureContext, item: ItemEntry | undefined): Promise<SessionPlace | undefined> {
  if (!item) return inboxPlace(inboxCwd());
  const project = ctx.catalog.project(item.projectSlug);
  const result = await itemPlace(item, project);
  if (result.ok) return result.place;
  const edit = 'Edit Project';
  void vscode.window.showWarningMessage(`AgentDesk: ${result.message}`, edit).then((picked) => {
    if (picked === edit) void vscode.commands.executeCommand(EDIT_PROJECT_COMMAND, project && new ProjectNode(project));
  });
  return undefined;
}

async function listModels(ctx: FeatureContext, provider: AgentProvider): Promise<ModelInfo[]> {
  try {
    return (await provider.listModels?.()) ?? [];
  } catch (err) {
    ctx.log.warn(`Listing the models of ${provider.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * From an item node: in that item. From the Inbox node: in the Inbox. From
 * the palette: in the active work item (S-09), else the Inbox.
 */
async function newSession(
  s: Services,
  node?: AgentDeskNode | NewSessionRequest,
  providerId?: AgentProviderId | 'test',
): Promise<ChatController | undefined> {
  const { ctx } = s;
  await ctx.catalog.ready();
  const request = node && 'itemId' in node && typeof node.itemId === 'string' ? node : undefined;
  if (request && !ctx.catalog.item(request.itemId)) {
    void vscode.window.showWarningMessage(`AgentDesk: the work item ${request.itemId} is no longer in the vault.`);
    return undefined;
  }
  const item = request
    ? ctx.catalog.item(request.itemId)
    : node instanceof ItemNode
      ? (ctx.catalog.item(node.entry.id) ?? node.entry)
      : node instanceof InboxNode
        ? undefined
        : ctx.activeItem.get();
  try {
    const place = await placeFor(ctx, item);
    if (!place) return undefined;
    const resolved =
      providerId && providerId !== 'test' ? await s.registry.pick(providerId) : await selectProvider(ctx, s.registry);
    if (!resolved) throw new Error(`${PROVIDER_NAMES[providerId as AgentProviderId]} is not available.`);
    const { provider, notice } = resolved;
    if (notice) ctx.log.info(notice);
    const settings = agentSettings();
    const started = await startOn(s, item, place, provider, settings.defaultReasoningEffort, settings.defaultMode);
    const controller = openPanel(s, {
      doc: started.doc,
      writer: new SessionFileWriter(sessionsDirFor(ctx, item), deps(ctx)),
      session: started.session,
      provider,
      models: started.models,
      cwd: place.cwd,
      fresh: { item, place },
    });
    for (const n of [notice, started.notice, ...place.notices]) if (n) controller.notice('info', n);
    if (request?.fromHandoff && item) {
      controller.notice(
        'info',
        `Continuing "${item.title}" from its handoff (handoff.md): the agent has it in this session's context. Send the message below or write your own.`,
      );
      controller.post({ type: 'draft', text: CONTINUE_DRAFT });
    }
    return controller;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log.error(`New Session failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: could not start a session. ${message}`);
    return undefined;
  }
}

function sessionsDirFor(ctx: FeatureContext, item: ItemEntry | undefined): string {
  return item ? itemSessionsDir(item.dir) : inboxSessionsDir(ctx.vaultRoot());
}

/** Starts a new session on `provider` in `place`: model by precedence, the given effort and mode. */
async function startOn(
  s: Services,
  item: ItemEntry | undefined,
  place: SessionPlace,
  provider: AgentProvider,
  effort: EffortChoice,
  mode: AgentMode = 'default',
): Promise<{ session: AgentSession; doc: SessionDocument; models: ModelInfo[]; notice?: string }> {
  const { ctx } = s;
  const models = await listModels(ctx, provider);
  const projectDefault = item && ctx.catalog.project(item.projectSlug)?.project?.defaultModel;
  const userDefault = isProviderId(provider.id) ? agentSettings().defaultModels[provider.id] : undefined;
  const pref = startPreference(projectDefault, userDefault);
  const choice = chooseModel(models, pref.preferred, pref.what);
  const level = effortLevel(effort);
  const session = await provider.startSession({
    cwd: place.cwd,
    extraReadDirs: place.extraReadDirs,
    systemContext: place.systemContext,
    model: choice.model,
    ...(level ? { effort: level } : {}),
    ...(mode !== 'default' ? { mode } : {}),
  });
  const doc: SessionDocument = {
    meta: newSessionMeta({ id: session.sessionId, provider: provider.id, workItem: item?.id, model: choice.model }),
    turns: [],
  };
  if (level) doc.meta.effort = level;
  if (mode !== 'default' && session.setMode && !session.unsupportedModes?.[mode]) doc.meta.mode = mode;
  const using = choice.model ? ` (${choice.model})` : '';
  ctx.log.info(
    `Chat session ${session.sessionId} started with provider "${provider.id}"${using}${level ? `, effort ${level}` : ''} in ${item?.id ?? 'Inbox'}, cwd ${place.cwd}`,
  );
  return { session, doc, models, ...(choice.notice ? { notice: choice.notice } : {}) };
}

/**
 * The header's provider switch (before the first message): a session on
 * `id` in the same place takes over the panel; the unused one is disposed.
 */
async function switchProvider(
  s: Services,
  old: ChatController,
  oldDoc: SessionDocument,
  fresh: FreshSession,
  id: AgentProviderId,
  stillOpen: () => boolean,
): Promise<void> {
  const { ctx } = s;
  const picked = await s.registry.pick(id);
  if (!picked) throw new Error(s.registry.get(id)?.unavailableReason?.() ?? 'it is not available.');
  const effort = oldDoc.meta.effort ? parseEffort(oldDoc.meta.effort) : agentSettings().defaultReasoningEffort;
  const mode = isAgentMode(oldDoc.meta.mode) ? oldDoc.meta.mode : 'default';
  const started = await startOn(s, fresh.item, fresh.place, picked.provider, effort, mode);
  if (!stillOpen()) {
    // A message was sent meanwhile (or the panel closed): the session stays where it is.
    await started.session.dispose();
    return;
  }
  if (oldDoc.meta.titleSource === 'manual') {
    started.doc.meta.title = oldDoc.meta.title;
    started.doc.meta.titleSource = 'manual';
  }
  const panel = old.panel;
  ctx.log.info(`Chat session ${oldDoc.meta.id} (${oldDoc.meta.provider}) replaced by ${started.doc.meta.id} on ${id}.`);
  await old.detach();
  const controller = openPanel(s, {
    doc: started.doc,
    writer: new SessionFileWriter(sessionsDirFor(ctx, fresh.item), deps(ctx)),
    session: started.session,
    provider: picked.provider,
    models: started.models,
    cwd: fresh.place.cwd,
    fresh,
    panel,
  });
  controller.notice('info', `This session now runs on ${picked.provider.label}.`);
  for (const n of [picked.notice, started.notice]) if (n) controller.notice('info', n);
}

/** S-34: `turn` (a search hit's transcript turn) is scrolled into view and highlighted, also in an open panel. */
async function openSession(
  s: Services,
  arg?: SessionNode | string,
  turn?: number,
): Promise<ChatController | undefined> {
  const { ctx } = s;
  const file =
    arg instanceof SessionNode
      ? arg.entry.file
      : typeof arg === 'string'
        ? arg
        : await pickSessionFile(ctx, 'AgentDesk: Open Session', { includeArchived: true });
  if (!file) return undefined;
  const entry = ctx.catalog.sessionByFile(file);
  const open =
    (entry && ctx.openSessions.get(entry.id)) ??
    ctx.openSessions.all().find((o) => o.file !== undefined && pathKey(o.file) === pathKey(file));
  if (open) {
    open.reveal();
    if (turn !== undefined) {
      [...s.controllers].find((c) => c.sessionId === open.sessionId)?.post({ type: 'revealTurn', turn });
    }
    return undefined;
  }
  let parsed: ParsedSessionFile;
  try {
    parsed = await readSession(file);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log.error(`Open Session failed for ${file}: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: could not open the session. ${message}`);
    return undefined;
  }
  // S-42: an external stub has no transcript here; the externalAgent feature shows where it is.
  if (parsed.meta && sessionKind(parsed.meta) === 'external') {
    await vscode.commands.executeCommand(OPEN_EXTERNAL_SESSION_COMMAND, file);
    return undefined;
  }
  const notices: string[] = [];
  const meta = parsed.meta ?? {
    ...newSessionMeta({ id: file, provider: 'unknown', title: path.basename(file, path.extname(file)) }),
  };
  if (parsed.problems.length) {
    ctx.log.warn(`Session ${file} opens read-only: ${parsed.problems.join(' ')}`);
    notices.push(
      `This session file can't be read safely, so it opens read-only and is never written: ${parsed.problems[0]}`,
    );
  }
  // Test mode replays everything on echo, as New Session does.
  // S-35: the first available implementation (Copilot: SDK, else vscode.lm).
  const resolved = isTestMode(ctx)
    ? { provider: s.registry.get('echo') }
    : await s.registry.forSession(meta.provider as ProviderId);
  // S-37: a session never switches billing route (e.g. a hand-edited `provider`).
  const mismatch = resolved?.provider && !isTestMode(ctx) ? billingMismatch(meta, resolved.provider.id) : undefined;
  if (mismatch) notices.push(mismatch);
  const provider = mismatch ? undefined : resolved?.provider;
  if (resolved && 'notice' in resolved && resolved.notice) notices.push(resolved.notice);
  if (!provider && !parsed.problems.length && !mismatch) {
    notices.push(`The provider "${meta.provider}" of this session is not available, so it opens read-only.`);
  }
  const doc: SessionDocument = { meta, turns: parsed.turns };
  // S-21 (several windows, rule 2): a session live in another window opens read-only here.
  const owner = ctx.statusBus.ownerOf(meta.id);
  const liveElsewhere = owner && !owner.local;
  if (liveElsewhere) {
    notices.push(
      `This session is live in the window "${owner.folder || 'another window'}", so it opens read-only here. Continue it in that window.`,
    );
  }
  let session: AgentSession | undefined;
  let models: ModelInfo[] = [];
  let cwd: string | undefined;
  if (provider && !parsed.problems.length && !liveElsewhere) {
    try {
      await ctx.catalog.ready();
      const item = meta.workItem ? ctx.catalog.item(meta.workItem) : undefined;
      if (meta.workItem && !item) notices.push(`The work item ${meta.workItem} of this session was not found.`);
      const placed = item ? await itemPlace(item, ctx.catalog.project(item.projectSlug)) : undefined;
      // Reopening is never refused: without a repo the session runs in the Inbox folder.
      if (placed && !placed.ok) notices.push(placed.message);
      const place = placed?.ok ? placed.place : inboxPlace(inboxCwd());
      cwd = place.cwd;
      notices.push(...place.notices);
      models = await listModels(ctx, provider);
      const projectDefault = item && ctx.catalog.project(item.projectSlug)?.project?.defaultModel;
      const choice = meta.model
        ? chooseModel(models, meta.model, 'session')
        : chooseModel(models, projectDefault, 'project default');
      if (choice.notice) notices.push(choice.notice);
      const level = effortLevel(parseEffort(meta.effort));
      session = await provider.resumeSession(meta.id, {
        cwd: place.cwd,
        extraReadDirs: place.extraReadDirs,
        systemContext: place.systemContext,
        model: choice.model,
        ...(level ? { effort: level } : {}),
        ...(isAgentMode(meta.mode) && meta.mode !== 'default' ? { mode: meta.mode } : {}),
        history: historyFromTurns(parsed.turns),
        ...(meta.providerSessionId ? { providerSessionId: meta.providerSessionId } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error(`Resume of ${file} failed: ${message}`, err);
      notices.push(`The session could not be resumed, so it opens read-only: ${message}`);
    }
  }
  const writer = new SessionFileWriter(path.dirname(file), deps(ctx), file);
  const controller = openPanel(s, { doc, writer, session, provider, models, cwd });
  for (const n of notices) controller.notice('warning', n);
  if (turn !== undefined) controller.post({ type: 'revealTurn', turn });
  return controller;
}

function openPanel(
  s: Services,
  o: {
    doc: SessionDocument;
    writer: SessionFileWriter;
    session?: AgentSession;
    provider?: AgentProvider;
    models?: readonly ModelInfo[];
    /** The session's working folder (files touched are stored relative to it). */
    cwd?: string;
    /** A new session (not reopened): its provider can still be switched. */
    fresh?: FreshSession;
    /** Reuse this (already loaded) panel instead of opening one: provider switch. */
    panel?: ChatPanel;
  },
): ChatController {
  const { ctx } = s;
  const { doc, session, provider } = o;
  // S-36: the SDK's own session id goes into the front-matter (written at the next save), so a reopen resumes it.
  if (session?.providerSessionId && doc.meta.providerSessionId !== session.providerSessionId) {
    doc.meta.providerSessionId = session.providerSessionId;
  }
  const panel =
    o.panel ?? ChatPanel.create({ extension: ctx.extension, log: ctx.log, editors: s.editors, title: doc.meta.title });
  if (o.panel) panel.setTitle(doc.meta.title);
  const controller = new ChatController({
    attached: !!o.panel,
    panel,
    session,
    sessionId: doc.meta.id,
    providerLabel: provider?.label ?? doc.meta.provider,
    billing: sessionBilling(doc.meta),
    log: ctx.log,
    snapshot: () => ({ title: doc.meta.title, history: historyItems(doc.turns) }),
  });
  s.controllers.add(controller);
  if (session) {
    // S-38: Claude may replace its session during the first turn (unknown on resume); the next save stores the new id.
    controller.register({
      onEvent: () => {
        const id = session.providerSessionId;
        if (id && doc.meta.providerSessionId !== id) doc.meta.providerSessionId = id;
      },
    });
  }
  controller.register(new ChatHeaderModule(ctx.catalog, () => doc.meta.workItem, controller));
  if (o.cwd) controller.register(new WorkspaceInfoModule({ cwd: o.cwd, git: runGit, view: controller }));
  // Context meter: read-only panels show the saved figures; live ones save new ones (front-matter `context`).
  let saveContext: (() => void) | undefined;
  controller.register(
    new ContextUsageModule({
      initial: doc.meta.context,
      view: controller,
      record: (c) => {
        doc.meta.context = c;
      },
      save: () => saveContext?.(),
    }),
  );
  const snapshots = snapshotStoreFor(ctx.extension, ctx.log);
  const filesTouched = new FilesTouchedModule({
    doc,
    store: snapshots,
    cwd: o.cwd,
    view: controller,
    open: (file, label) => openTouchedFile(snapshots, doc.meta.id, file, label),
    log: ctx.log,
    headBaseline: (file) => headBaselineOf(file, runGit),
  });
  controller.register(filesTouched);
  if (session) {
    controller.register(
      new ProviderChoiceModule({
        current: provider?.id ?? doc.meta.provider,
        choices: () => providerChoices(s.registry),
        switchTo:
          o.fresh && !isTestMode(ctx)
            ? (id, stillOpen) => switchProvider(s, controller, doc, o.fresh!, id, stillOpen)
            : undefined,
        hasTurns: () => doc.turns.length > 0,
        view: controller,
      }),
    );
    const models = modelChoice(ctx, doc, session, o.models ?? [], controller, provider?.id);
    controller.register(models);
    const favouritesChanged = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`agentdesk.${SETTING_KEYS.favoriteModels}`)) models.refresh();
    });
    controller.onDidDispose(() => favouritesChanged.dispose());
    controller.register(
      new EffortChoiceModule({
        session,
        models: o.models ?? [],
        initial: parseEffort(doc.meta.effort),
        currentModel: () => doc.meta.model,
        view: controller,
        record: (effort) => {
          const level = effortLevel(effort);
          if (level) doc.meta.effort = level;
          else delete doc.meta.effort;
        },
      }),
    );
    controller.register(
      new ModeChoiceModule({
        session,
        initial: isAgentMode(doc.meta.mode) ? doc.meta.mode : 'default',
        view: controller,
        record: (mode) => {
          if (mode !== 'default') doc.meta.mode = mode;
          else delete doc.meta.mode;
        },
      }),
    );
    const persistence = new SessionPersistence(
      doc,
      o.writer,
      { ...deps(ctx), catalog: ctx.catalog, log: ctx.log },
      controller,
      provider,
    );
    controller.register(persistence);
    saveContext = () => persistence.saveAfterTurn();
    const wrapUp = new WrapUpModule({
      doc,
      provider,
      persistence,
      item: () => {
        const item = doc.meta.workItem ? ctx.catalog.item(doc.meta.workItem) : undefined;
        return item && { dir: item.dir, title: item.title };
      },
      writeLock: ctx.writeLock,
      view: controller,
      progress: withCancellableProgress,
      log: ctx.log,
    });
    controller.register(wrapUp);
    const status = new SessionStatusModule(doc, ctx.statusBus, persistence, controller);
    controller.register(status);
    controller.register(new PermissionsModule(session, controller));
    controller.register(
      new MentionsModule({
        cwd: o.cwd,
        itemDir: () => (doc.meta.workItem ? ctx.catalog.item(doc.meta.workItem)?.dir : undefined),
        listFiles: findCwdFiles,
        view: controller,
        log: ctx.log,
      }),
    );
    controller.register(
      new VaultSafetyModule({
        session,
        cwd: o.cwd,
        vaultRoot: () => ctx.vaultRoot(),
        contextDirs: () => contextDirsFor(ctx, doc.meta.workItem),
        fingerprints: s.fingerprints,
        filesTouched,
        view: controller,
        git: runGit,
        trash: (file) => Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true })),
        log: ctx.log,
        home: os.homedir(),
      }),
    );
    const registration = ctx.openSessions.add({
      sessionId: doc.meta.id,
      get file() {
        return persistence.file;
      },
      reveal: () => controller.reveal(),
      active: () => panel.active,
      focused: () => panel.focused,
      markDone: () => status.markDone(),
      wrapUp: () => wrapUp.run(),
      rename: (title) => persistence.rename(title),
      moveTo: (dir, workItem) => persistence.moveTo(dir, workItem),
    });
    controller.onDidDispose(() => registration.dispose());
  } else if (o.writer.file) {
    // Read-only panel: registered so a second open reveals it; edits go to disk
    // (a broken file is refused there and never rewritten).
    let file = o.writer.file;
    const pdeps = { ...deps(ctx), catalog: ctx.catalog, log: ctx.log };
    const registration = ctx.openSessions.add({
      sessionId: doc.meta.id,
      get file() {
        return file;
      },
      reveal: () => controller.reveal(),
      active: () => panel.active,
      focused: () => panel.focused,
      rename: async (title) => {
        file = (
          await editClosedSession(file, pdeps, (d) => {
            d.meta.title = title;
            d.meta.titleSource = 'manual';
          })
        ).file;
        doc.meta.title = title;
        controller.setTitle(title);
      },
      moveTo: async (dir, workItem) => {
        file = (
          await editClosedSession(
            file,
            pdeps,
            (d) => {
              if (workItem) d.meta.workItem = workItem;
              else delete d.meta.workItem;
            },
            dir,
          )
        ).file;
      },
    });
    controller.onDidDispose(() => registration.dispose());
  }
  controller.onDidDispose(() => s.controllers.delete(controller));
  if (o.panel) controller.start();
  return controller;
}

/** Where a new session runs, kept so a provider switch can start the replacement in the same place. */
interface FreshSession {
  readonly item: ItemEntry | undefined;
  readonly place: SessionPlace;
}

/** A cancellable progress notification; cancelling aborts the signal (S-26 Wrap Up). */
function withCancellableProgress<T>(title: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return Promise.resolve(
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_p, token) => {
        const ctl = new AbortController();
        token.onCancellationRequested(() => ctl.abort());
        return run(ctl.signal);
      },
    ),
  );
}

function modelChoice(
  ctx: FeatureContext,
  doc: SessionDocument,
  session: AgentSession,
  models: readonly ModelInfo[],
  controller: ChatController,
  providerId: string | undefined,
): ModelChoiceModule {
  const favProvider = isProviderId(providerId) ? providerId : undefined;
  const slug = (): string | undefined =>
    doc.meta.workItem ? ctx.catalog.item(doc.meta.workItem)?.projectSlug : undefined;
  return new ModelChoiceModule({
    models,
    current: doc.meta.model,
    session,
    view: controller,
    projectDefault: () => {
      const p = slug();
      return p ? ctx.catalog.project(p)?.project?.defaultModel : undefined;
    },
    writeProjectDefault: doc.meta.workItem
      ? async (model) => {
          if (!ctx.writeLock.isWritable) throw new Error('the vault is write-locked.');
          const p = slug();
          if (!p) throw new Error('the work item of this session was not found.');
          const { file, changed } = await updateProject(ctx.vaultRoot(), p, { defaultModel: model }, deps(ctx));
          if (changed) await ctx.catalog.applyChanges([{ path: file, kind: 'changed' }]);
        }
      : undefined,
    recordModel: (model) => {
      doc.meta.model = model;
    },
    ...(favProvider
      ? {
          favorites: () => favoritesFor(agentSettings(), favProvider),
          // User settings only (ConfigurationTarget.Global), never a workspace's settings file.
          toggleFavorite: async (model: string) => {
            const cfg = vscode.workspace.getConfiguration('agentdesk');
            const current = cfg.inspect<unknown>(SETTING_KEYS.favoriteModels)?.globalValue;
            const next = toggleFavoriteList(Array.isArray(current) ? current : [], favProvider, model);
            await cfg.update(SETTING_KEYS.favoriteModels, next, vscode.ConfigurationTarget.Global);
          },
        }
      : {}),
  });
}

/**
 * Session QuickPick from the catalog (palette use without a tree node), newest
 * first. With `includeArchived` (Open Session), archived sessions follow,
 * marked "(archived)": picking one opens it, and its "Restore" button
 * restores it instead (agentdesk.restore).
 */
export async function pickSessionFile(
  ctx: FeatureContext,
  title = 'AgentDesk: Open Session',
  opts: { includeArchived?: boolean } = {},
): Promise<string | undefined> {
  await ctx.catalog.ready();
  const all = ctx.catalog.allSessions();
  const byNewest = (a: SessionEntry, b: SessionEntry): number =>
    (b.updated || b.created).localeCompare(a.updated || a.created);
  const live = all.filter((x) => !x.archived);
  const archived = opts.includeArchived ? all.filter((x) => x.archived).sort(byNewest) : [];
  if (!live.length && !archived.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no saved sessions yet.');
    return undefined;
  }
  const where = (x: SessionEntry): string => (x.itemId ? (ctx.catalog.item(x.itemId)?.title ?? x.itemId) : 'Unfiled');
  const restoreButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('discard'),
    tooltip: 'Restore from the archive',
  };
  type Pick = vscode.QuickPickItem & { file?: string; entry?: SessionEntry };
  const items: Pick[] = live.map((x) => ({
    label: x.title,
    description: where(x),
    detail: x.created.slice(0, 16).replace('T', ' '),
    file: x.file,
  }));
  if (archived.length) {
    items.push({ label: 'Archived', kind: vscode.QuickPickItemKind.Separator });
    for (const x of archived) {
      items.push({
        label: x.title,
        description: `(archived) · ${where(x)}`,
        detail: (x.updated || x.created).slice(0, 16).replace('T', ' '),
        file: x.file,
        entry: x,
        buttons: [restoreButton],
      });
    }
  }
  const qp = vscode.window.createQuickPick<Pick>();
  qp.title = title;
  qp.items = items;
  qp.matchOnDescription = true;
  return new Promise<string | undefined>((resolve) => {
    let picked: string | undefined;
    qp.onDidAccept(() => {
      picked = qp.selectedItems[0]?.file;
      qp.hide();
    });
    qp.onDidTriggerItemButton((e) => {
      if (!e.item.entry) return;
      const node = new ArchivedSessionNode(e.item.entry);
      qp.hide();
      void vscode.commands.executeCommand('agentdesk.restore', node);
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve(picked);
    });
    qp.show();
  });
}

function deps(ctx: FeatureContext): { writeLock: FeatureContext['writeLock']; vaultLock: FeatureContext['vaultLock'] } {
  return { writeLock: ctx.writeLock, vaultLock: ctx.vaultLock };
}

/** S-24: the `context/` folders to fingerprint, the session's own item first, then every other item. */
function contextDirsFor(ctx: FeatureContext, workItem: string | undefined): string[] {
  const own = workItem ? ctx.catalog.item(workItem) : undefined;
  const dirs = own ? [contextDir(own.dir)] : [];
  for (const item of ctx.catalog.allItems()) if (item !== own) dirs.push(contextDir(item.dir));
  return dirs;
}
