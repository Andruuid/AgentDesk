// Runs in Node: workspaceInfo.ts imports no vscode.
import { describe, expect, it } from 'vitest';
import type { GitExec, GitResult } from '../../core/git/gitExec';
import type { HostToWebview } from '../../shared/protocol/chat';
import { WorkspaceInfoModule, workspaceView } from './workspaceInfo';

function git(answers: Record<string, { code: number; stdout: string }>): GitExec {
  return async (args) => {
    const a = answers[args.join(' ')] ?? { code: 128, stdout: '' };
    const r: GitResult = { ...a, stderr: '' };
    return r;
  };
}

describe('workspaceView', () => {
  it('names the branch, a detached commit, or the folder alone', async () => {
    expect(await workspaceView(git({ 'branch --show-current': { code: 0, stdout: 'main\n' } }), 'C:\\r')).toEqual({
      cwd: 'C:\\r',
      branch: 'main',
    });
    expect(
      await workspaceView(
        git({ 'branch --show-current': { code: 0, stdout: '\n' }, 'rev-parse --short HEAD': { code: 0, stdout: 'abc123\n' } }),
        '/r',
      ),
    ).toEqual({ cwd: '/r', branch: 'abc123', detached: true });
    expect(await workspaceView(git({}), '/r')).toEqual({ cwd: '/r' });
    expect(await workspaceView(() => Promise.reject(new Error('no git')), '/r')).toEqual({ cwd: '/r' });
  });

  it('posts on ready and again after a turn only when it changed', async () => {
    let branch = 'main';
    const posts: HostToWebview[] = [];
    const m = new WorkspaceInfoModule({
      cwd: '/r',
      git: async () => ({ code: 0, stdout: branch, stderr: '' }),
      view: { post: (msg) => posts.push(msg) },
    });
    m.onReady();
    await m.refresh();
    m.onEvent({ type: 'done', reason: 'completed' });
    await m.refresh();
    expect(posts).toEqual([{ type: 'workspace', cwd: '/r', branch: 'main' }]);
    branch = 'feature/x';
    await m.refresh();
    expect(posts.at(-1)).toEqual({ type: 'workspace', cwd: '/r', branch: 'feature/x' });
  });
});
