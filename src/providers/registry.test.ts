import { describe, expect, it } from 'vitest';
import { ProviderRegistry, parseProviderSetting } from './registry';
import type { AgentProvider, ProviderId } from './types';

function fake(id: ProviderId, available: boolean): AgentProvider {
  return {
    id,
    label: `${id} label`,
    isAvailable: async () => available,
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

  it('keeps the preferred one when nothing is available, so sending shows its error', async () => {
    const r = new ProviderRegistry([fake('copilot', false), fake('echo', true)]);
    expect(await r.resolve('copilot')).toEqual({ provider: r.get('copilot') });
  });
});
