// Runs in Node: effortChoice.ts imports no vscode.
import { describe, expect, it, vi } from 'vitest';
import { mapEffort } from '../../providers/effort';
import type { AgentSession, ModelInfo } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import { EffortChoiceModule, effortNote, NO_EFFORT_REASON, parseEffort } from './effortChoice';

const MODELS: ModelInfo[] = [
  { id: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium', 'high'] },
  { id: 'gpt-4o', label: 'GPT-4o', efforts: [] },
  { id: 'opus', label: 'Opus' },
];

describe('mapEffort / effortNote', () => {
  it('maps to the nearest level the model has; nothing when it has none', () => {
    expect(mapEffort('high', ['low', 'medium', 'high'])).toBe('high');
    expect(mapEffort('max', ['low', 'medium', 'high'])).toBe('high');
    expect(mapEffort('xhigh', ['low', 'high', 'max'])).toBe('high');
    expect(mapEffort('low', ['medium', 'high'])).toBe('medium');
    expect(mapEffort('low', [])).toBeUndefined();
    expect(mapEffort(undefined, ['low'])).toBeUndefined();
  });

  it('notes a replaced or dropped level; nothing for unknown models or default', () => {
    expect(effortNote('max', MODELS[0])).toBe('GPT-5 has no "max" effort; "high" is sent.');
    expect(effortNote('high', MODELS[1])).toBe('GPT-4o has no reasoning effort setting, so none is sent.');
    expect(effortNote('high', MODELS[0])).toBeUndefined();
    expect(effortNote('high', MODELS[2])).toBeUndefined();
    expect(effortNote('default', MODELS[1])).toBeUndefined();
    expect(parseEffort('xhigh')).toBe('xhigh');
    expect(parseEffort('extreme')).toBe('default');
    expect(parseEffort(undefined)).toBe('default');
  });
});

function setup(session: Partial<AgentSession>, model = 'gpt-5') {
  const posts: HostToWebview[] = [];
  const recorded: string[] = [];
  let current = model;
  const module = new EffortChoiceModule({
    session: session as AgentSession,
    models: MODELS,
    initial: 'medium',
    currentModel: () => current,
    view: { post: (m) => posts.push(m) },
    record: (e) => recorded.push(e),
  });
  return { module, posts, recorded, setModel: (m: string) => (current = m) };
}

describe('EffortChoiceModule', () => {
  it('posts the initial effort; a change calls setEffort (default = undefined) and records it', () => {
    const setEffort = vi.fn();
    const { module, posts, recorded } = setup({ setEffort });
    module.onReady();
    expect(posts.at(-1)).toEqual({ type: 'effort', effort: 'medium', available: true });
    module.onWebviewMessage({ type: 'setEffort', effort: 'max' });
    expect(setEffort).toHaveBeenLastCalledWith('max');
    expect(posts.at(-1)).toEqual({
      type: 'effort',
      effort: 'max',
      available: true,
      note: 'GPT-5 has no "max" effort; "high" is sent.',
    });
    module.onWebviewMessage({ type: 'setEffort', effort: 'default' });
    expect(setEffort).toHaveBeenLastCalledWith(undefined);
    expect(recorded).toEqual(['max', 'default']);
  });

  it('re-posts the note when the model changes', () => {
    const { module, posts, setModel } = setup({ setEffort: vi.fn() });
    module.onReady();
    setModel('gpt-4o');
    module.onWebviewMessage({ type: 'setModel', model: 'gpt-4o' });
    expect(posts.at(-1)).toMatchObject({ note: 'GPT-4o has no reasoning effort setting, so none is sent.' });
  });

  it('a provider without setEffort (vscode.lm) gets a disabled slider and changes nothing', () => {
    const { module, posts, recorded } = setup({});
    module.onReady();
    module.onWebviewMessage({ type: 'setEffort', effort: 'high' });
    expect(posts.at(-1)).toEqual({ type: 'effort', effort: 'medium', available: false, reason: NO_EFFORT_REASON });
    expect(recorded).toEqual([]);
  });
});
