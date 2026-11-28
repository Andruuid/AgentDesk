// Files-touched diffs (S-23): the `agentdesk-snapshot:` scheme serves the
// pre-edit baselines of core/session/snapshotStore.ts as read-only
// documents, and `openTouchedFile` opens `vscode.diff(baseline, file)`, or
// the plain file when the session has no baseline for it. S-36: a `git
// HEAD` baseline says so in the diff title ("git HEAD ↔ now").
//
// URI: `agentdesk-snapshot:/<file name>?<JSON {"s": sessionId, "p": absolute path}>`.
// The path part is only the file name, so the editor picks the language
// mode and shows a readable tab title. A new file's baseline is empty.
//
// One SnapshotStore per extension (`snapshotStoreFor`), so the chat panels,
// the tree command and the content provider share its cached indexes.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Baseline, SnapshotStore } from '../../core/session/snapshotStore';

export const SNAPSHOT_SCHEME = 'agentdesk-snapshot';

const stores = new WeakMap<vscode.ExtensionContext, SnapshotStore>();

/** The extension's snapshot store, `<globalStorage>/snapshots`. */
export function snapshotStoreFor(extension: vscode.ExtensionContext, log?: vscode.LogOutputChannel): SnapshotStore {
  let store = stores.get(extension);
  if (!store) {
    store = new SnapshotStore(path.join(extension.globalStorageUri.fsPath, 'snapshots'), {
      warn: (m) => log?.warn(m),
    });
    stores.set(extension, store);
  }
  return store;
}

export function snapshotUri(sessionId: string, file: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: SNAPSHOT_SCHEME,
    path: `/${path.basename(file)}`,
    query: JSON.stringify({ s: sessionId, p: file }),
  });
}

export class SnapshotContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly store: SnapshotStore) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = parseQuery(uri.query);
    if (!q) return '';
    const baseline = await this.store.baseline(q.s, q.p);
    return baseline?.kind === 'text' ? baseline.text : '';
  }
}

/** Registers the `agentdesk-snapshot:` scheme (once, from the sessions feature). */
export function registerSnapshotProvider(store: SnapshotStore): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, new SnapshotContentProvider(store));
}

/**
 * Opens the diff of `file` (absolute) since the session first touched it:
 * baseline on the left, the current file on the right. Without a baseline
 * the plain file opens; a file that no longer exists shows its baseline.
 */
export async function openTouchedFile(
  store: SnapshotStore,
  sessionId: string,
  file: string,
  label: string,
): Promise<void> {
  const fileUri = vscode.Uri.file(file);
  const [baseline, exists] = await Promise.all([store.baseline(sessionId, file), fileExists(fileUri)]);
  if (!baseline) {
    if (!exists) {
      void vscode.window.showWarningMessage(`AgentDesk: ${label} does not exist and has no snapshot.`);
      return;
    }
    await vscode.window.showTextDocument(fileUri, { preview: true });
    return;
  }
  const left = snapshotUri(sessionId, file);
  if (!exists) {
    void vscode.window.showInformationMessage(`AgentDesk: ${label} no longer exists; showing its pre-edit snapshot.`);
    await vscode.window.showTextDocument(left, { preview: true });
    return;
  }
  await vscode.commands.executeCommand('vscode.diff', left, fileUri, diffTitle(label, baseline), { preview: true });
}

/** S-36: a `git HEAD` baseline (a write reported only afterwards, or made through a shell) is labelled as such. */
export function diffTitle(label: string, baseline: Baseline): string {
  const since =
    baseline.source === 'git'
      ? baseline.kind === 'new'
        ? 'not in git HEAD'
        : 'git HEAD'
      : baseline.kind === 'new'
        ? 'new file'
        : 'before session';
  return `${label} (${since} ↔ now)`;
}

function parseQuery(query: string): { s: string; p: string } | undefined {
  try {
    const q = JSON.parse(query) as { s?: unknown; p?: unknown };
    return typeof q.s === 'string' && typeof q.p === 'string' ? { s: q.s, p: q.p } : undefined;
  } catch {
    return undefined;
  }
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
