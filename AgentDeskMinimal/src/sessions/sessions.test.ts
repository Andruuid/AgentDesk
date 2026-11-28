import { describe, expect, it } from 'vitest';
import { parseClaudeTranscript } from './claudeSessions';
import { parseFlatYaml } from './copilotSessions';
import { projectOf } from './types';

describe('projectOf', () => {
  it('names the repo folder, also from an agent worktree', () => {
    expect(projectOf('C:\\ClaudeCode\\AgentDesk')).toBe('AgentDesk');
    expect(projectOf('C:\\ClaudeCode\\AgentDesk\\.claude\\worktrees\\agent-1')).toBe('AgentDesk');
    expect(projectOf('/home/a/shop/')).toBe('shop');
  });
});

describe('parseFlatYaml', () => {
  it('reads top-level keys and strips quotes', () => {
    expect(parseFlatYaml('id: abc\ncwd: C:\\r\nsummary: "Fix \\"x\\""\n')).toEqual({
      id: 'abc',
      cwd: 'C:\\r',
      summary: 'Fix "x"',
    });
  });
});

describe('parseClaudeTranscript', () => {
  const line = (o: object) => JSON.stringify(o);
  it('takes folder, branch, first prompt, and the newest title', () => {
    const head = [
      line({ type: 'queue-operation' }),
      line({ type: 'user', isMeta: true, cwd: '/r', message: { content: '<command-name>/x</command-name>' } }),
      line({ type: 'user', cwd: '/r', gitBranch: 'main', timestamp: 't1', message: { content: 'Build the board' } }),
    ].join('\n');
    const tail = line({ type: 'ai-title', aiTitle: 'Kanban board' });
    const s = parseClaudeTranscript('id1', '/p.jsonl', head, tail, new Date(0))!;
    expect(s).toMatchObject({ id: 'id1', title: 'Kanban board', cwd: '/r', branch: 'main', created: 't1' });
    expect(parseClaudeTranscript('id1', '/p', head, '', new Date(0))!.title).toBe('Build the board');
    expect(parseClaudeTranscript('id2', '/p', line({ type: 'queue-operation' }), '', new Date(0))).toBeUndefined();
  });
});
