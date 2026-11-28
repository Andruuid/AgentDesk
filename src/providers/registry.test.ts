import { describe, expect, it } from 'vitest';
import { ProviderRegistry, parseProviderSetting } from './registry';
import type { AgentProvider, ProviderId } from './types';

function fake(id: ProviderId, available: boolean, label = `${id} label`, reason?: string): AgentProvider {
  return {
    id,
    label,
    isAvailable: async () => available,
    ...(reason ? { unavailableReason: () => reason } : {}),
    startSession: () => Promise.reject(new Error('not used')),
    resumeSession: () => Promise.reject(new Error('not used')),
  };
}

describe('ProviderRegistry', () => {
  it('parses the setting, defaulting to copilot', () => {
    expect(parseProviderSetting('claude-code')).toBe('claude-code');
    expect(parseProviderSetting('echo')).toBe('echo');
    expect(parseProviderSetting('nope')).toBe('copilot');
    expect(parseProviderSetting(undefined)).toBe('copilot');
  });

  it('returns the preferred provider when available', async () => {
    const r = new ProviderRegistry([fake('copilot', true), fake('echo', true)]);
    expect((await r.resolve('echo')).provider.id).toBe('echo');
    expect(await r.resolve('copilot')).toEqual({ provider: r.get('copilot') });
  });

  it('falls back with a notice when the preferred one is missing, never to echo', async () => {
    const r = new ProviderRegistry([fake('copilot', true), fake('echo', true)]);
    const res = await r.resolve('claude-code');
    expect(res.provider.id).toBe('copilot');
    expect(res.notice).toMatch(/Claude Code is not available/);
  });

  it('S-37: says why Claude Code is skipped, and never falls back onto Claude Code (another bill)', async () => {
    const claude = fake(
      'claude-code',
      false,
      'Claude Code (Anthropic)',
      'Claude Code (Anthropic) is not available: not signed in.',
    );
    const r = new ProviderRegistry([fake('copilot', true, 'Copilot'), claude]);
    expect(await r.resolve('claude-code')).toEqual({
      provider: r.get('copilot'),
      notice: 'Claude Code (Anthropic) is not available: not signed in. Using Copilot.',
    });
    const down = new ProviderRegistry([fake('copilot', false, 'Copilot'), fake('claude-code', true)]);
    expect((await down.resolve('copilot')).provider.id).toBe('copilot');
  });

  it('keeps the preferred one when nothing is available, so sending shows its error', async () => {
    const r = new ProviderRegistry([fake('copilot', false), fake('echo', true)]);
    expect(await r.resolve('copilot')).toEqual({ provider: r.get('copilot') });
  });

  it('S-35: tries implementations of one id in order and says why the first was skipped', async () => {
    const sdk = fake('copilot', false, 'Copilot (SDK)', 'Copilot (SDK) is not signed in. Run `gh auth login`.');
    const lm = fake('copilot', true, 'Copilot (VS Code LM)');
    const r = new ProviderRegistry([sdk, lm, fake('echo', true)]);
    expect(r.get('copilot')).toBe(sdk);
    expect(await r.resolve('copilot')).toEqual({
      provider: lm,
      notice: 'Copilot (SDK) is not signed in. Run `gh auth login`. Using Copilot (VS Code LM).',
    });
    expect(await r.forSession('copilot')).toEqual((await r.pick('copilot'))!);
    expect(r.all()).toHaveLength(3);
  });

  it('S-35: the first implementation wins when available; none available = the last one', async () => {
    const sdk = fake('copilot', true, 'Copilot (SDK)');
    const lm = fake('copilot', true, 'Copilot (VS Code LM)');
    expect(await new ProviderRegistry([sdk, lm]).resolve(undefined)).toEqual({ provider: sdk });
    const down = new ProviderRegistry([fake('copilot', false, 'a'), fake('copilot', false, 'b')]);
    expect((await down.resolve('copilot')).provider.label).toBe('b');
    expect((await down.forSession('copilot'))?.provider.label).toBe('b');
    expect(await down.forSession('claude-code')).toBeUndefined();
  });
});
