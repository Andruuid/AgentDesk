// Runs in Node: contextUsage.ts imports no vscode.
import { describe, expect, it } from 'vitest';
import type { HostToWebview } from '../../shared/protocol/chat';
import { type ContextFigures, ContextUsageModule } from './contextUsage';

function setup(initial?: ContextFigures) {
  const posts: HostToWebview[] = [];
  const recorded: ContextFigures[] = [];
  let saves = 0;
  const m = new ContextUsageModule({
    initial,
    view: { post: (msg) => posts.push(msg) },
    record: (c) => recorded.push(c),
    save: () => saves++,
  });
  return { m, posts, recorded, saves: () => saves };
}

describe('ContextUsageModule', () => {
  it('stays hidden without figures and shows the saved ones on ready', () => {
    const empty = setup();
    empty.m.onReady();
    expect(empty.posts).toEqual([]);
    const saved = setup({ used: 1_000, limit: 200_000 });
    saved.m.onReady();
    saved.m.onReady();
    expect(saved.posts).toEqual([
      { type: 'context', usedTokens: 1_000, limitTokens: 200_000 },
      { type: 'context', usedTokens: 1_000, limitTokens: 200_000 },
    ]);
  });

  it('posts changes, records compact figures and saves only between turns', () => {
    const t = setup();
    const categories = [{ id: 'messages', name: 'Messages', tokens: 900 }];
    t.m.onEvent({ type: 'turnStart', turnId: 't1' });
    t.m.onEvent({ type: 'context', usedTokens: 900, limitTokens: 1_000 });
    t.m.onEvent({ type: 'context', usedTokens: 900, limitTokens: 1_000 });
    expect(t.posts).toHaveLength(1);
    expect(t.saves()).toBe(0);
    t.m.onEvent({ type: 'done', reason: 'completed' });
    t.m.onEvent({ type: 'context', usedTokens: 950, limitTokens: 1_000, categories });
    expect(t.posts.at(-1)).toEqual({ type: 'context', usedTokens: 950, limitTokens: 1_000, categories });
    expect(t.recorded).toEqual([
      { used: 900, limit: 1_000 },
      { used: 950, limit: 1_000 },
    ]);
    expect(t.saves()).toBe(1);
  });
});
