// Entry point. Kept thin on purpose: features register themselves via
// src/ui/features/index.ts (conflict rule, see docs/golive-open.md).

import type * as vscode from 'vscode';
import { activateFeatures } from './ui/features/index';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  await activateFeatures(context);
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
