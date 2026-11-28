// Session persistence (S-19): the chat module that records the transcript
// and writes the session file at turn end (done / error) only, never on
// transient status. After the first exchange it titles the session (≤ 6
// words, from the provider's `ask` if it has one, else from the first user
// message) and the file is renamed to match; a manual rename wins forever.
// Rename and Move to Work Item of an open session go through here, so the
// panel keeps saving to the new path.

import * as path from 'node:path';
import type * as vscode from 'vscode';
import { cleanTitle, deriveTitle, titlePrompt } from '../../core/session/autoTitle';
import type { SessionDocument, Turn } from '../../core/session/sessionFile';
import { TranscriptRecorder, firstExchange } from '../../core/session/transcript';
import type { Catalog } from '../../core/vault/catalog';
import type { FileChange } from '../../core/vault/changeBatcher';
import { readSession, SessionFileWriter, type SavedFile } from '../../core/vault/sessionRepo';
import { VaultWriteError, type VaultWriteDeps } from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import type { AgentEvent, AgentProvider } from '../../providers/types';
import { clampText, type HistoryItem, type ToolView } from '../../shared/protocol/chat';
import type { ChatModule } from './chatController';

const TITLE_TIMEOUT_MS = 20_000;

export interface PersistenceDeps extends VaultWriteDeps {
  readonly catalog: Catalog;
  readonly log: vscode.LogOutputChannel;
}

/** The bits of the controller persistence talks back to. */
export interface PersistenceView {
  setTitle(title: string): void;
  notice(level: 'info' | 'warning' | 'error', text: string): void;
}

export class SessionPersistence implements ChatModule {
  private readonly recorder: TranscriptRecorder;
  /** True once the session had its first exchange (titled, or a resumed session). */
  private titled: boolean;
  private warnedNotSaved = false;
  private readonly titleAbort = new AbortController();
  /** Turn-end saves, one after the other, so callers and tests can wait for them. */
  private pendingTurnEnd: Promise<void> = Promise.resolve();
  /** The model-title request after the first exchange (never blocks later saves). */
  private pendingTitle: Promise<void> = Promise.resolve();

  constructor(
    readonly doc: SessionDocument,
    private readonly writer: SessionFileWriter,
    private readonly deps: PersistenceDeps,
    private readonly view: PersistenceView,
    private readonly provider: AgentProvider | undefined,
  ) {
    this.recorder = new TranscriptRecorder(doc);
    this.titled = doc.meta.titleSource === 'manual' || this.recorder.hasExchange;
  }

  get file(): string | undefined {
    return this.writer.file;
  }

  onUserMessage(text: string, attachments: readonly string[] = []): void {
    this.recorder.userMessage(text, attachments);
  }

  onEvent(e: AgentEvent): void {
    if (this.recorder.apply(e) === 'turnEnd') {
      const prev = this.pendingTurnEnd;
      this.pendingTurnEnd = prev.then(() => this.turnEnded()).catch(() => undefined);
    }
  }

  /**
   * Writes the file once more after the pending turn-end save, for
   * front-matter that changed after the turn ended (context meter). Nothing
   * before the first save.
   */
  saveAfterTurn(): void {
    this.pendingTurnEnd = this.pendingTurnEnd
      .then(() => (this.writer.file ? this.save(false) : false))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** Resolves once every turn-end save started so far, and the title request, have finished. */
  async whenSaved(): Promise<void> {
    await this.pendingTurnEnd;
    await this.pendingTitle;
  }

  dispose(): void {
    this.titleAbort.abort();
  }

  /** Manual rename: sets `titleSource: manual`; auto-titles never touch it again. */
  async rename(title: string): Promise<void> {
    const meta = this.doc.meta;
    meta.title = title;
    meta.titleSource = 'manual';
    meta.updated = new Date().toISOString();
    this.titled = true;
    this.view.setTitle(title);
    // Not saved yet (no turn): the first save uses the new title.
    if (this.writer.file) await this.save(true);
  }

  /** "Mark as Done" (S-21): persists `status: done`; rethrows when nothing was written. */
  async markDone(): Promise<void> {
    const meta = this.doc.meta;
    const previous = { status: meta.status, updated: meta.updated };
    meta.status = 'done';
    meta.updated = new Date().toISOString();
    try {
      await this.save(true);
    } catch (err) {
      Object.assign(meta, previous);
      throw err;
    }
  }

  /**
   * S-26 "Wrap Up": persists `summary`; rethrows when nothing was written
   * (the old summary is kept then). Returns the session file.
   */
  async setSummary(summary: string): Promise<string | undefined> {
    await this.pendingTurnEnd;
    const meta = this.doc.meta;
    const previous = { summary: meta.summary, updated: meta.updated };
    meta.summary = summary;
    meta.updated = new Date().toISOString();
    try {
      await this.save(true);
    } catch (err) {
      if (previous.summary === undefined) delete meta.summary;
      else meta.summary = previous.summary;
      meta.updated = previous.updated;
      throw err;
    }
    return this.writer.file;
  }

  async moveTo(dir: string, workItem: string | undefined): Promise<void> {
    const meta = this.doc.meta;
    if (workItem) meta.workItem = workItem;
    else delete meta.workItem;
    meta.updated = new Date().toISOString();
    const saved = await this.writer.moveTo(dir, this.doc);
    if (saved.file) await notifyCatalog(this.deps.catalog, saved);
  }

  private async turnEnded(): Promise<void> {
    const exchange = !this.titled && this.doc.meta.titleSource === 'auto' ? firstExchange(this.doc.turns) : undefined;
    if (exchange) {
      this.titled = true;
      this.doc.meta.title = deriveTitle(exchange.user);
      this.view.setTitle(this.doc.meta.title);
    }
    const ok = await this.save(false);
    if (ok && exchange) this.pendingTitle = this.askTitle(exchange.user, exchange.assistant);
  }

  /** Asks the provider for a better title once; keeps the derived one on any failure. */
  private async askTitle(user: string, assistant: string): Promise<void> {
    const ask = this.provider?.ask?.bind(this.provider);
    if (!ask) return;
    const timer = setTimeout(() => this.titleAbort.abort(), TITLE_TIMEOUT_MS);
    try {
      const raw = await ask(titlePrompt(user, assistant), {
        model: this.doc.meta.model,
        signal: this.titleAbort.signal,
      });
      const title = cleanTitle(raw);
      const meta = this.doc.meta;
      if (!title || meta.titleSource !== 'auto' || title === meta.title || this.titleAbort.signal.aborted) return;
      meta.title = title;
      this.view.setTitle(title);
      await this.save(false);
    } catch (err) {
      this.deps.log.info(
        `Session ${this.doc.meta.id}: no model title, keeping "${this.doc.meta.title}" (${String(err)})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Writes the file and updates the catalog. Returns false when nothing was written. */
  private async save(rethrow: boolean): Promise<boolean> {
    try {
      const saved = await this.writer.save(this.doc);
      await notifyCatalog(this.deps.catalog, saved);
      this.warnedNotSaved = false;
      return true;
    } catch (err) {
      if (rethrow) throw err;
      const reason =
        err instanceof VaultLockedError
          ? 'the vault is write-locked'
          : err instanceof Error
            ? err.message
            : String(err);
      this.deps.log.error(`Session ${this.doc.meta.id}: not saved: ${reason}`, err);
      if (!this.warnedNotSaved) {
        this.warnedNotSaved = true;
        this.view.notice('error', `This session was not saved: ${reason}. It is saved again after the next turn.`);
      }
      return false;
    }
  }
}

/** Tells the catalog about a written (and maybe renamed or moved) file right away. */
export function notifyCatalog(catalog: Catalog, saved: SavedFile): Promise<void> {
  const changes: FileChange[] = [{ path: saved.file, kind: 'changed' }];
  if (saved.previous) changes.push({ path: saved.previous, kind: 'deleted' });
  return catalog.applyChanges(changes);
}

/**
 * Turns as the webview shows them when a session opens. Each item carries
 * `turn`, its index in the transcript (the search index's turn numbering),
 * so S-34 can scroll to a search hit.
 */
export function historyItems(turns: readonly Turn[]): HistoryItem[] {
  const out: HistoryItem[] = [];
  turns.forEach((t, turn) => {
    const push = (item: HistoryItem): void => void out.push({ ...item, turn });
    if (t.kind === 'user') {
      // S-25: the attached files' names, shown as chips.
      push({
        role: 'user',
        text: t.text,
        ...(t.attachments?.length ? { attachments: t.attachments.slice(0, 100) } : {}),
      });
    } else if (t.kind === 'assistant') push({ role: 'assistant', text: t.text });
    else if (t.kind === 'notice') push({ role: 'notice', text: t.text, level: t.level });
    else if (t.kind === 'tool') {
      const tool: ToolView = {
        callId: t.callId,
        tool: t.tool,
        kind: t.toolKind,
        title: t.title,
        ok: t.ok,
        output: clampText(t.output),
        ...(t.error ? { error: t.error } : {}),
      };
      push({ role: 'tool', text: t.title, tool });
    } else if (t.kind === 'shell') {
      const tool: ToolView = {
        callId: t.callId,
        tool: 'shell',
        kind: 'shell',
        title: t.command,
        ok: t.exitCode === undefined || t.exitCode === 0,
        output: clampText(t.output),
      };
      push({ role: 'tool', text: t.command, tool });
    } else if (t.kind === 'permission') {
      push({ role: 'permission', text: t.title, permission: { decision: t.decision, by: t.by } });
    }
    // `fileEdit` turns are shown as files-touched chips (S-23, chat/filesTouched.ts), not as lines.
  });
  return out;
}

/**
 * Edits a session that is not open: reads the whole file, applies `edit`,
 * saves (renaming the file when the title changed) or moves it, and returns
 * where the file is now. Refuses a
 * file with broken markers, so it is never overwritten.
 */
export async function editClosedSession(
  file: string,
  deps: PersistenceDeps,
  edit: (doc: SessionDocument) => void,
  moveToDir?: string,
): Promise<SavedFile> {
  deps.writeLock.assertWritable();
  const parsed = await readSession(file);
  if (!parsed.meta || parsed.problems.length) {
    throw new VaultWriteError(
      `The session file ${file} is read-only because it can't be read safely: ${parsed.problems[0] ?? 'unknown problem'}`,
    );
  }
  const doc: SessionDocument = { meta: parsed.meta, turns: parsed.turns };
  edit(doc);
  doc.meta.updated = new Date().toISOString();
  const writer = new SessionFileWriter(path.dirname(file), deps, file);
  const saved = moveToDir ? await writer.moveTo(moveToDir, doc) : await writer.save(doc);
  await notifyCatalog(deps.catalog, saved);
  return saved;
}
