// "AgentDesk: New Session" (S-05) and "Open Session" (S-19).
// S-18: the provider comes from the registry, resolved from
// `agentdesk.defaultProvider` (copilot = vscode.lm). Test mode
// (ExtensionMode.Test, i.e. the smoke tests) always stays on echo.
// S-19: every panel gets a ChatController (thin dispatcher) with the
// SessionPersistence module; sessions are created in a work item (tree
// context) or the Inbox (palette), and saved ones reopen with their history.

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { newSessionMeta, type ParsedSessionFile, type SessionDocument } from '../../core/session/sessionFile';
import { historyFromTurns } from '../../core/session/transcript';
import {
  inboxSessionsDir,
  itemSessionsDir,
  pathKey,
  readSession,
  SessionFileWriter,
} from '../../core/vault/sessionRepo';
import { EchoProvider } from '../../providers/echo/echoProvider';
import { LmProvider } from '../../providers/lm/lmProvider';
import { ProviderRegistry, type ResolvedProvider } from '../../providers/registry';
import type { AgentProvider, AgentSession, ProviderId } from '../../providers/types';
import { ChatController } from '../chat/chatController';
import { LastEditorTracker } from '../chat/insertAtCursor';
import { editClosedSession, historyItems, SessionPersistence } from '../chat/sessionPersistence';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { OPEN_SESSION_COMMAND, SessionNode } from '../tree/nodes/sessionNode';
import { ChatPanel } from '../webviews/chatPanel';
import type { Feature, FeatureContext } from './index';

export const NEW_SESSION_COMMAND = 'agentdesk.newSession';
export { OPEN_SESSION_COMMAND };

interface Services {
  readonly ctx: FeatureContext;
  readonly registry: ProviderRegistry;
  readonly editors: LastEditorTracker;
  readonly controllers: Set<ChatController>;
}

export const chatFeature: Feature = {
  id: 'chat',
  activate(ctx) {
    const s: Services = {
      ctx,
      registry: new ProviderRegistry([new LmProvider(), new EchoProvider()]),
      editors: new LastEditorTracker(),
      controllers: new Set(),
    };
    ctx.extension.subscriptions.push(
      s.editors,
      vscode.commands.registerCommand(NEW_SESSION_COMMAND, (node?: AgentDeskNode) => newSession(s, node)),
      vscode.commands.registerCommand(OPEN_SESSION_COMMAND, (arg?: SessionNode | string) => openSession(s, arg)),
      { dispose: () => [...s.controllers].forEach((c) => c.dispose()) },
    );
  },
};

export async function selectProvider(ctx: FeatureContext, registry: ProviderRegistry): Promise<ResolvedProvider> {
  if (isTestMode(ctx)) return { provider: registry.get('echo')! };
  return registry.resolve(vscode.workspace.getConfiguration('agentdesk').get('defaultProvider'));
}

function isTestMode(ctx: FeatureContext): boolean {
  return ctx.extension.extensionMode === vscode.ExtensionMode.Test;
}

function cwd(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

/** From an item node: in that item. Otherwise (palette, Inbox node): in the Inbox. S-20 adds the active item. */
async function newSession(s: Services, node?: AgentDeskNode): Promise<ChatController | undefined> {
  const { ctx } = s;
  const item = node instanceof ItemNode ? node.entry : undefined;
  try {
    const { provider, notice } = await selectProvider(ctx, s.registry);
    if (notice) ctx.log.info(notice);
    const session = await provider.startSession({ cwd: cwd(), extraReadDirs: [], systemContext: '' });
    const doc: SessionDocument = {
      meta: newSessionMeta({ id: session.sessionId, provider: provider.id, workItem: item?.id }),
      turns: [],
    };
    const dir = item ? itemSessionsDir(item.dir) : inboxSessionsDir(ctx.vaultRoot());
    ctx.log.info(`Chat session ${session.sessionId} started with provider "${provider.id}" in ${item?.id ?? 'Inbox'}`);
    const controller = openPanel(s, { doc, writer: new SessionFileWriter(dir, deps(ctx)), session, provider });
    if (notice) controller.notice('info', notice);
    return controller;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log.error(`New Session failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: could not start a session. ${message}`);
    return undefined;
  }
}

async function openSession(s: Services, arg?: SessionNode | string): Promise<ChatController | undefined> {
  const { ctx } = s;
  const file = arg instanceof SessionNode ? arg.entry.file : typeof arg === 'string' ? arg : await pickSessionFile(ctx);
  if (!file) return undefined;
  const entry = ctx.catalog.sessionByFile(file);
  const open =
    (entry && ctx.openSessions.get(entry.id)) ??
    ctx.openSessions.all().find((o) => o.file !== undefined && pathKey(o.file) === pathKey(file));
  if (open) {
    open.reveal();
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
  const provider = isTestMode(ctx) ? s.registry.get('echo') : s.registry.get(meta.provider as ProviderId);
  if (!provider && !parsed.problems.length) {
    notices.push(`The provider "${meta.provider}" of this session is not available, so it opens read-only.`);
  }
  const doc: SessionDocument = { meta, turns: parsed.turns };
  let session: AgentSession | undefined;
  if (provider && !parsed.problems.length) {
    try {
      session = await provider.resumeSession(meta.id, {
        cwd: cwd(),
        extraReadDirs: [],
        systemContext: '',
        model: meta.model,
        history: historyFromTurns(parsed.turns),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error(`Resume of ${file} failed: ${message}`, err);
      notices.push(`The session could not be resumed, so it opens read-only: ${message}`);
    }
  }
  const writer = new SessionFileWriter(path.dirname(file), deps(ctx), file);
  const controller = openPanel(s, { doc, writer, session, provider });
  for (const n of notices) controller.notice('warning', n);
  return controller;
}

function openPanel(
  s: Services,
  o: { doc: SessionDocument; writer: SessionFileWriter; session?: AgentSession; provider?: AgentProvider },
): ChatController {
  const { ctx } = s;
  const { doc, session, provider } = o;
  const panel = ChatPanel.create({ extension: ctx.extension, log: ctx.log, editors: s.editors, title: doc.meta.title });
  const controller = new ChatController({
    panel,
    session,
    sessionId: doc.meta.id,
    providerLabel: provider?.label ?? doc.meta.provider,
    log: ctx.log,
    snapshot: () => ({ title: doc.meta.title, history: historyItems(doc.turns) }),
  });
  s.controllers.add(controller);
  if (session) {
    const persistence = new SessionPersistence(
      doc,
      o.writer,
      { ...deps(ctx), catalog: ctx.catalog, log: ctx.log },
      controller,
      provider,
    );
    controller.register(persistence);
    const registration = ctx.openSessions.add({
      sessionId: doc.meta.id,
      get file() {
        return persistence.file;
      },
      reveal: () => controller.reveal(),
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
  return controller;
}

/** Session QuickPick from the catalog (palette use without a tree node), newest first. */
export async function pickSessionFile(
  ctx: FeatureContext,
  title = 'AgentDesk: Open Session',
): Promise<string | undefined> {
  await ctx.catalog.ready();
  const sessions = ctx.catalog.allSessions().filter((x) => !x.archived);
  if (!sessions.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no saved sessions yet.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    sessions.map((x) => ({
      label: x.title,
      description: x.itemId ? (ctx.catalog.item(x.itemId)?.title ?? x.itemId) : 'Inbox',
      detail: x.created.slice(0, 16).replace('T', ' '),
      file: x.file,
    })),
    { title, matchOnDescription: true },
  );
  return picked?.file;
}

function deps(ctx: FeatureContext): { writeLock: FeatureContext['writeLock']; vaultLock: FeatureContext['vaultLock'] } {
  return { writeLock: ctx.writeLock, vaultLock: ctx.vaultLock };
}
