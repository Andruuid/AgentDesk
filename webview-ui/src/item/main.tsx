import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { ItemWebviewToHost } from '../../../src/shared/protocol/item';
import { ItemApp } from './ItemApp';
import '../shared/markdown.css';
import './item.css';

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };

// The CSP has no unsafe-eval: stop zod from probing `new Function` for its JIT.
z.config({ jitless: true });

const vscode = acquireVsCodeApi();
const post = (message: ItemWebviewToHost): void => vscode.postMessage(message);

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ItemApp post={post} />
    </StrictMode>,
  );
}
