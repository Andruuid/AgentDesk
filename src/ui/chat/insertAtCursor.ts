// "Insert at Cursor" for chat code blocks (S-18). While the chat panel has
// focus `activeTextEditor` is undefined, so this remembers the last text
// editor that was active and inserts there (replacing its selections).

import * as vscode from 'vscode';

export class LastEditorTracker implements vscode.Disposable {
  private last: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
  private readonly sub = vscode.window.onDidChangeActiveTextEditor((e) => {
    if (e) this.last = e;
  });

  /** The last active text editor that is still open, if any. */
  get editor(): vscode.TextEditor | undefined {
    const e = vscode.window.activeTextEditor ?? this.last;
    if (!e || e.document.isClosed) return undefined;
    // A remembered editor whose tab was closed is no longer visible; find the document's current editor.
    return (
      vscode.window.visibleTextEditors.find((v) => v === e) ??
      vscode.window.visibleTextEditors.find((v) => v.document === e.document)
    );
  }

  dispose(): void {
    this.sub.dispose();
  }
}

/** Inserts `code` at every cursor of the last active editor. Returns false when no editor is open. */
export async function insertAtCursor(tracker: LastEditorTracker, code: string): Promise<boolean> {
  const editor = tracker.editor;
  if (!editor) return false;
  const selections = editor.selections;
  const shown = await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn });
  return shown.edit((b) => {
    for (const s of selections) b.replace(s, code);
  });
}
