// Runs in Node: modelChoice.ts imports only types.
import { describe, expect, it, vi } from 'vitest';
import type { AgentSession, ModelInfo } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import { chooseModel, findModel, ModelChoiceModule } from './modelChoice';

const MODELS: ModelInfo[] = [
  { id: 'copilot-gpt-4o', label: 'GPT-4o', family: 'gpt-4o' },
  { id: 'copilot-claude-sonnet', label: 'Claude Sonnet', family: 'claude-sonnet' },
];

describe('chooseModel', () => {
  it('matches the project default by id or family, case-insensitively', () => {
    expect(chooseModel(MODELS, 'Claude-Sonnet', 'project default')).toEqual({ model: 'copilot-claude-sonnet' });
    expect(chooseModel(MODELS, 'copilot-gpt-4o', 'project default')).toEqual({ model: 'copilot-gpt-4o' });
    expect(findModel(MODELS, ' GPT-4O ')?.id).toBe('copilot-gpt-4o');
  });

  it('falls back to the first model with a notice when the default is unavailable (AC5)', () => {
    const c = chooseModel(MODELS, 'o9-preview', 'project default');
    expect(c.model).toBe('copilot-gpt-4o');
    expect(c.notice).toMatch(/default model "o9-preview" is not available; using GPT-4o/);
  });

  it('without a preference uses the first model; without a list passes the preference through', () => {
    expect(chooseModel(MODELS, undefined, 'session')).toEqual({ model: 'copilot-gpt-4o' });
    expect(chooseModel([], 'x', 'session')).toEqual({ model: 'x' });
    expect(chooseModel([], undefined, 'session')).toEqual({ model: undefined });
  });
});

function setup(writeProjectDefault?: (m: string) => Promise<void>) {
  const posts: HostToWebview[] = [];
  const notices: string[] = [];
  const setModel = vi.fn();
  const recorded: string[] = [];
  let projectDefault: string | undefined = 'gpt-4o';
  const module = new ModelChoiceModule({
    models: MODELS,
    current: 'copilot-gpt-4o',
    session: { setModel } as unknown as AgentSession,
    view: { post: (m) => posts.push(m), notice: (_l, t) => notices.push(t) },
    projectDefault: () => projectDefault,
    writeProjectDefault:
      writeProjectDefault &&
      (async (m) => {
        await writeProjectDefault(m);
        projectDefault = m;
      }),
    recordModel: (m) => recorded.push(m),
  });
  return { module, posts, notices, setModel, recorded };
}

describe('ModelChoiceModule', () => {
  it('posts the models with the resolved project default on ready', () => {
    const { module, posts } = setup(async () => undefined);
    module.onReady();
    expect(posts.at(-1)).toEqual({
      type: 'models',
      models: [
        { id: 'copilot-gpt-4o', label: 'GPT-4o' },
        { id: 'copilot-claude-sonnet', label: 'Claude Sonnet' },
      ],
      current: 'copilot-gpt-4o',
      projectDefault: 'copilot-gpt-4o',
      canSetDefault: true,
    });
  });

  it('a pick mid-session switches the session and records the model (AC5)', () => {
    const { module, setModel, recorded, notices } = setup();
    module.onWebviewMessage({ type: 'setModel', model: 'copilot-claude-sonnet' });
    expect(setModel).toHaveBeenCalledWith('copilot-claude-sonnet');
    expect(recorded).toEqual(['copilot-claude-sonnet']);
    module.onEvent({ type: 'session', sessionId: 's', model: 'copilot-claude-sonnet', resumed: true });
    expect(notices).toEqual([]);
  });

  it('warns when the provider used another model than the picked one', () => {
    const { module, notices, posts } = setup();
    module.onWebviewMessage({ type: 'setModel', model: 'copilot-claude-sonnet' });
    module.onEvent({ type: 'session', sessionId: 's', model: 'copilot-gpt-4o', resumed: true });
    expect(notices[0]).toMatch(/Claude Sonnet is not available; this message used GPT-4o/);
    expect(posts.at(-1)).toMatchObject({ type: 'models', current: 'copilot-gpt-4o' });
  });

  it('refuses models the provider does not offer', () => {
    const { module, setModel, notices } = setup();
    module.onWebviewMessage({ type: 'setModel', model: 'nope' });
    expect(setModel).not.toHaveBeenCalled();
    expect(notices[0]).toMatch(/not offered/);
  });

  it('"Make project default" writes and reports; Inbox sessions cannot', async () => {
    const write = vi.fn(async () => undefined);
    const { module, posts, notices } = setup(write);
    module.onWebviewMessage({ type: 'setDefaultModel', model: 'copilot-claude-sonnet' });
    // No polling deadline: wait for the write's notice itself.
    while (notices.length < 1) await new Promise((r) => setImmediate(r));
    expect(write).toHaveBeenCalledWith('copilot-claude-sonnet');
    expect(posts.at(-1)).toMatchObject({ projectDefault: 'copilot-claude-sonnet' });

    const inbox = setup();
    inbox.module.onReady();
    expect(inbox.posts.at(-1)).toMatchObject({ canSetDefault: false });
  });
});
