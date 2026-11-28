// Runs in Node: providerChoice.ts imports no vscode.
import { describe, expect, it, vi } from 'vitest';
import { ProviderRegistry } from '../../providers/registry';
import type { AgentProvider } from '../../providers/types';
import type { HostToWebview, ProviderChoiceView } from '../../shared/protocol/chat';
import { LOCKED_NOTICE, ProviderChoiceModule, providerChoices } from './providerChoice';

const CHOICES: ProviderChoiceView[] = [
  { id: 'copilot', label: 'Copilot', billing: 'copilot', available: true },
  { id: 'claude-code', label: 'Claude Code', billing: 'anthropic', available: true },
];

function setup(o: { choices?: ProviderChoiceView[]; turns?: number; switchable?: boolean } = {}) {
  const posts: HostToWebview[] = [];
  const notices: string[] = [];
  const switchTo = vi.fn(async (_id: string, _stillOpen: () => boolean) => undefined);
  const module = new ProviderChoiceModule({
    current: 'copilot',
    choices: async () => o.choices ?? CHOICES,
    switchTo: o.switchable === false ? undefined : switchTo,
    hasTurns: () => (o.turns ?? 0) > 0,
    view: { post: (m) => posts.push(m), notice: (_l, t) => notices.push(t) },
  });
  return { module, posts, notices, switchTo };
}

describe('ProviderChoiceModule', () => {
  it('posts the available providers on ready; a switch before the first message starts the other one', async () => {
    const { module, posts, switchTo } = setup();
    module.onReady();
    await module.whenLoaded();
    await new Promise((r) => setImmediate(r));
    expect(posts.at(-1)).toEqual({ type: 'providers', current: 'copilot', choices: CHOICES, locked: false });
    await module.select('claude-code');
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(switchTo.mock.calls[0]![0]).toBe('claude-code');
    expect(switchTo.mock.calls[0]![1]()).toBe(true);
  });

  it('after the first message the switch is read-only and refuses with a notice', async () => {
    const { module, posts, notices, switchTo } = setup();
    module.onReady();
    await module.whenLoaded();
    const pending = module.select('claude-code');
    module.onUserMessage();
    await pending;
    // The user sent while the switch was starting: the switch must give up.
    expect(switchTo.mock.calls[0]![1]()).toBe(false);
    await module.select('claude-code');
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([LOCKED_NOTICE]);
    expect(posts.at(-1)).toMatchObject({ type: 'providers', locked: true });
  });

  it('a session with turns starts locked and never loads the choices', async () => {
    const choices = vi.fn(async () => CHOICES);
    const posts: HostToWebview[] = [];
    const module = new ProviderChoiceModule({
      current: 'claude-code',
      choices,
      switchTo: vi.fn(),
      hasTurns: () => true,
      view: { post: (m) => posts.push(m), notice: () => undefined },
    });
    module.onReady();
    expect(choices).not.toHaveBeenCalled();
    expect(posts).toEqual([{ type: 'providers', current: 'claude-code', choices: [], locked: true }]);
  });

  it('an unavailable provider is refused with its reason; no switch for reopened sessions', async () => {
    const { module, notices, switchTo } = setup({
      choices: [CHOICES[0]!, { ...CHOICES[1]!, available: false, reason: 'The `claude` CLI is not signed in.' }],
    });
    module.onReady();
    await module.whenLoaded();
    await module.select('claude-code');
    expect(switchTo).not.toHaveBeenCalled();
    expect(notices).toEqual(['The `claude` CLI is not signed in.']);

    const reopened = setup({ switchable: false });
    reopened.module.onReady();
    expect(reopened.posts.at(-1)).toEqual({ type: 'providers', current: 'copilot', choices: [], locked: true });
  });
});

describe('providerChoices', () => {
  const fake = (id: AgentProvider['id'], ok: boolean, reason?: string): AgentProvider =>
    ({
      id,
      label: id,
      isAvailable: async () => ok,
      unavailableReason: () => reason,
      startSession: async () => undefined as never,
      resumeSession: async () => undefined as never,
    }) as AgentProvider;

  it('lists Copilot and Claude Code with billing and availability; echo is never offered', async () => {
    const registry = new ProviderRegistry([
      fake('copilot', true),
      fake('claude-code', false, 'Claude Code is not installed.'),
      fake('echo', true),
    ]);
    expect(await providerChoices(registry)).toEqual([
      { id: 'copilot', label: 'Copilot', billing: 'copilot', available: true },
      {
        id: 'claude-code',
        label: 'Claude Code',
        billing: 'anthropic',
        available: false,
        reason: 'Claude Code is not installed.',
      },
    ]);
    expect(await providerChoices(new ProviderRegistry([fake('copilot', true)]))).toHaveLength(1);
  });
});
