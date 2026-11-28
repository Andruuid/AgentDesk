// Messages between the board webview and the extension host, and the board's
// data. Shared by both sides (no vscode, no DOM).

export const PHASES = ['Planning', 'Implementing', 'Validating', 'Complete'] as const;
export type Phase = (typeof PHASES)[number];

export function isPhase(v: unknown): v is Phase {
  return typeof v === 'string' && (PHASES as readonly string[]).includes(v);
}

export type Provider = 'claude' | 'copilot';

export interface BoardCard {
  /** `<provider>:<sessionId>` */
  key: string;
  provider: Provider;
  title: string;
  project: string;
  cwd: string;
  branch?: string;
  /** ISO time of the last change. */
  updated: string;
  phase: Phase;
  /** Copilot: which client made it (vscode-agent-host = the Agents window, sdk, cli...). */
  client?: string;
}

export interface BoardModel {
  /** Cards of the projects on the board only. */
  cards: BoardCard[];
  /** The projects on the board (the user picks them). */
  projects: string[];
}

/** open = the card click (Agents window); project = ask for a project name. */
export type CardAction = 'open' | 'terminal' | 'file' | 'project';

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'chooseProjects' }
  | { type: 'move'; key: string; phase: Phase }
  | { type: 'action'; key: string; action: CardAction };

export type HostToWebview = { type: 'model'; model: BoardModel; surface: 'panel' | 'view' };
