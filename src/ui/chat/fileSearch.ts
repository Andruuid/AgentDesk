// The `@file` file list (S-25): vscode.workspace.findFiles over the session
// cwd. The cwd is a repo or worktree that need not be a workspace folder, so
// the search uses a RelativePattern on it. node_modules and .git are
// excluded; at most FILE_LIST_MAX files are listed. Cancelled through the
// signal. ui/chat/mentions.ts caches the result per cwd.

import * as vscode from 'vscode';
import { type FileLister, relativeSlashed } from './mentions';

export const FILE_LIST_MAX = 20_000;
const EXCLUDE = '{**/node_modules/**,**/.git/**}';

export const findCwdFiles: FileLister = async (cwd, signal) => {
  const cts = new vscode.CancellationTokenSource();
  const onAbort = (): void => cts.cancel();
  signal.addEventListener('abort', onAbort);
  try {
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(vscode.Uri.file(cwd), '**/*'),
      EXCLUDE,
      FILE_LIST_MAX,
      cts.token,
    );
    return uris.map((u) => relativeSlashed(cwd, u.fsPath));
  } finally {
    signal.removeEventListener('abort', onAbort);
    cts.dispose();
  }
};
