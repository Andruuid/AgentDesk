import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { WebviewToHost } from '../../../src/shared/protocol/chat';
import { ChatApp } from './ChatApp';
import '../shared/markdown.css';
import './chat.css';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

// The CSP has no unsafe-eval: stop zod from probing `new Function` for its JIT.
z.config({ jitless: true });

const vscode = acquireVsCodeApi();
const post = (message: WebviewToHost): void => vscode.postMessage(message);

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ChatApp post={post} />
    </StrictMode>,
  );
}
