import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { BoardWebviewToHost } from '../../../src/shared/protocol/board';
import { BoardApp } from './BoardApp';
import './board.css';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

// The CSP has no unsafe-eval: stop zod from probing `new Function` for its JIT.
z.config({ jitless: true });

const vscode = acquireVsCodeApi();
const post = (message: BoardWebviewToHost): void => vscode.postMessage(message);
const viewState = { getState: () => vscode.getState(), setState: (state: unknown) => vscode.setState(state) };

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <BoardApp post={post} viewState={viewState} />
    </StrictMode>,
  );
}
