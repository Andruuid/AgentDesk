import type { WebviewToHost } from '../../src/shared/protocol';

interface VsCodeApi {
  postMessage(msg: WebviewToHost): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

export const vscode: VsCodeApi = acquireVsCodeApi();

export interface ViewState {
  zoom: number;
  project: string;
  hideComplete: boolean;
}

export function readViewState(): ViewState {
  const s = (vscode.getState() ?? {}) as Partial<ViewState>;
  return {
    zoom: typeof s.zoom === 'number' ? Math.min(100, Math.max(50, s.zoom)) : 100,
    project: typeof s.project === 'string' ? s.project : '',
    hideComplete: s.hideComplete === true,
  };
}

export function writeViewState(s: ViewState): void {
  vscode.setState(s);
}
