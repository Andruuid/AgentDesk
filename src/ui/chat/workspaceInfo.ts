// The session's working folder and its git branch, shown above the message
// box. The branch is read when the webview loads and again after each turn
// (the agent may have switched it); git failing or no repository = folder
// only. No vscode import.

import { currentBranch } from '../../core/git/branchOps';
import type { GitExec } from '../../core/git/gitExec';
import type { AgentEvent } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule } from './chatController';

export interface WorkspaceView {
  cwd: string;
  branch?: string;
  detached?: boolean;
}

/** Branch of `cwd`, or the short commit id on a detached HEAD; folder only outside a repository. */
export async function workspaceView(git: GitExec, cwd: string): Promise<WorkspaceView> {
  try {
    const branch = await currentBranch(git, cwd);
    if (branch) return { cwd, branch };
    const head = await git(['rev-parse', '--short', 'HEAD'], cwd);
    const sha = head.code === 0 ? head.stdout.trim() : '';
    return sha ? { cwd, branch: sha, detached: true } : { cwd };
  } catch {
    return { cwd };
  }
}

export class WorkspaceInfoModule implements ChatModule {
  private last = '';
  private disposed = false;

  constructor(
    private readonly o: {
      cwd: string;
      git: GitExec;
      view: { post(msg: HostToWebview): void };
    },
  ) {}

  onReady(): void {
    this.last = '';
    void this.refresh();
  }

  onEvent(e: AgentEvent): void {
    if (e.type === 'done' || e.type === 'error') void this.refresh();
  }

  async refresh(): Promise<void> {
    const view = await workspaceView(this.o.git, this.o.cwd);
    const json = JSON.stringify(view);
    if (this.disposed || json === this.last) return;
    this.last = json;
    this.o.view.post({ type: 'workspace', ...view });
  }

  dispose(): void {
    this.disposed = true;
  }
}
