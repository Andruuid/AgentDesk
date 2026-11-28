// Files touched (S-23): the chat module that records every applied agent
// edit. No vscode import (opening the diff is injected).
//
// - `fileEdit` with `phase: 'applied'`: the pre-edit content (or "new file")
//   is recorded as the baseline in the snapshot store (the first one per
//   file per session wins), and the file is added once to the session's
//   `filesTouched` front-matter, which SessionPersistence writes at turn end.
// - The webview gets the whole list (`filesTouched`) on `ready` and on every
//   change; it shows one chip per file. A chip click (`openFileTouched`)
//   opens the diff against the baseline, or the plain file without one.
// - S-36: an applied `fileEdit` without before-content (the Copilot SDK
//   reported the write only afterwards) gets a `git HEAD` baseline (source
//   `git`, `headBaseline`); the diff title says so.
// - Reopened sessions: the list is the front-matter plus the snapshot index
//   (absolute paths; this also covers an edit whose turn was never saved).

import type { SessionDocument } from '../../core/session/sessionFile';
import { TouchedFiles } from '../../core/session/filesTouched';
import {
  type BaselineInput,
  type BaselineSource,
  NEW_FILE,
  type SnapshotStore,
} from '../../core/session/snapshotStore';
import { pathKey } from '../../core/vault/sessionRepo';
import type { AgentEvent } from '../../providers/types';
import type { HostToWebview, TouchedFileView } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

export interface FilesTouchedDeps {
  readonly doc: SessionDocument;
  readonly store: SnapshotStore;
  /** The session's working folder; undefined when unknown (read-only panel). */
  readonly cwd: string | undefined;
  readonly view: { post(msg: HostToWebview): void };
  /** Opens the diff of an absolute path (snapshotContentProvider.openTouchedFile). */
  open(file: string, label: string): Promise<void>;
  readonly log: { error(message: string, ...args: unknown[]): void };
  /**
   * S-36: the `git HEAD` baseline of a file (core/git/headBaseline.ts), for
   * an edit reported without its before-content; undefined = none.
   */
  headBaseline?(file: string): Promise<BaselineInput | undefined>;
}

export class FilesTouchedModule implements ChatModule {
  private readonly touched: TouchedFiles;
  /** Absolute path keys of files the session created. */
  private readonly created = new Set<string>();
  private readonly loaded: Promise<void>;
  /** The latest baseline write; a chip click waits for it. */
  private recording: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly d: FilesTouchedDeps) {
    this.touched = new TouchedFiles(d.doc.meta.filesTouched, d.cwd);
    this.loaded = this.loadIndex();
  }

  /** Resolves once the snapshot index of a reopened session is merged in. */
  ready(): Promise<void> {
    return this.loaded;
  }

  onEvent(e: AgentEvent): void {
    if (e.type !== 'fileEdit' || e.phase !== 'applied') return;
    if (e.op === 'create' || e.before !== undefined) {
      this.record(e.path, e.op === 'create', e.op === 'create' ? NEW_FILE : { text: e.before! }, 'edit');
      return;
    }
    // S-36: an edit reported only afterwards (no before-content) gets a `git HEAD` baseline.
    const head = this.d.headBaseline?.(e.path).catch((err: unknown) => {
      this.d.log.error(`Session ${this.d.doc.meta.id}: the git HEAD baseline of ${e.path} failed`, err);
      return undefined;
    });
    this.record(e.path, false, head, 'git');
  }

  /**
   * Adds `file` (absolute) to the list and records its baseline (first one
   * wins). S-24: the per-turn git check calls it with `source: 'git'` and a
   * `git HEAD` baseline (or NEW_FILE) for files written by other means.
   */
  record(
    file: string,
    created: boolean,
    before: BaselineInput | Promise<BaselineInput | undefined> | undefined,
    source: BaselineSource,
  ): void {
    const sessionId = this.d.doc.meta.id;
    if (created) this.created.add(pathKey(file));
    if (before) {
      // In order (the first baseline per file wins), also when one waits for git.
      this.recording = Promise.all([this.recording, before])
        .then(([, b]) => (b ? this.d.store.recordBaseline(sessionId, file, b, source) : false))
        .catch((err: unknown) => {
          this.d.log.error(`Session ${sessionId}: the snapshot of ${file} was not saved`, err);
        });
    }
    if (this.touched.add(file)) {
      this.d.doc.meta.filesTouched = this.touched.stored();
      this.post();
    }
  }

  onReady(): void {
    this.post();
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type !== 'openFileTouched') return;
    const file = this.touched.list().find((f) => f.stored === msg.file);
    if (!file) return;
    if (!file.path) {
      this.d.view.post({
        type: 'notice',
        level: 'warning',
        text: `${file.label} can't be opened: the session's folder is not known here.`,
      });
      return;
    }
    const abs = file.path;
    Promise.all([this.loaded, this.recording])
      .then(() => this.d.open(abs, file.label))
      .catch((err: unknown) => {
        this.d.log.error(`Opening the diff of ${file.path} failed`, err);
        this.d.view.post({ type: 'notice', level: 'error', text: `Could not open ${file.label}: ${String(err)}` });
      });
  }

  dispose(): void {
    this.disposed = true;
  }

  private async loadIndex(): Promise<void> {
    try {
      const entries = await this.d.store.list(this.d.doc.meta.id);
      let changed = false;
      for (const e of entries) {
        if (e.baseline === NEW_FILE) this.created.add(pathKey(e.path));
        changed = this.touched.add(e.path) || changed;
      }
      if (changed || entries.some((e) => e.baseline === NEW_FILE)) this.post();
    } catch (err) {
      this.d.log.error(`Session ${this.d.doc.meta.id}: the snapshot index could not be read`, err);
    }
  }

  private post(): void {
    if (this.disposed) return;
    const files: TouchedFileView[] = this.touched.list().map((f) => ({
      id: f.stored,
      label: f.label,
      ...(f.path && this.created.has(pathKey(f.path)) ? { created: true } : {}),
    }));
    this.d.view.post({ type: 'filesTouched', files });
  }
}
