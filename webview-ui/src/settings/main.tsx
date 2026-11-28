import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { SettingsWebviewToHost } from '../../../src/shared/protocol/settings';
import { SettingsApp } from './SettingsApp';
import './settings.css';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

// The CSP has no unsafe-eval: stop zod from probing `new Function` for its JIT.
z.config({ jitless: true });

const vscode = acquireVsCodeApi();
const post = (message: SettingsWebviewToHost): void => vscode.postMessage(message);

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SettingsApp post={post} />
    </StrictMode>,
  );
}
