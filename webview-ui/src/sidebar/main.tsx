import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { SidebarWebviewToHost } from '../../../src/shared/protocol/sidebar';
import { SidebarApp } from './SidebarApp';
// Codicon font + classes (bundled; Vite emits codicon.ttf beside sidebar.css).
import '@vscode/codicons/dist/codicon.css';
import './sidebar.css';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

// The CSP has no unsafe-eval: stop zod from probing `new Function` for its JIT.
z.config({ jitless: true });

const vscode = acquireVsCodeApi();
const post = (message: SidebarWebviewToHost): void => vscode.postMessage(message);
const viewState = { getState: () => vscode.getState(), setState: (state: unknown) => vscode.setState(state) };

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SidebarApp post={post} viewState={viewState} />
    </StrictMode>,
  );
}
