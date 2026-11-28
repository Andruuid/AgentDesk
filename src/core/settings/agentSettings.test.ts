import { describe, expect, it } from 'vitest';
import { orderModels, parseFavorite, readAgentSettings } from './agentSettings';

describe('agentSettings', () => {
  it('reads and sanitizes values, falling back to defaults', () => {
    const values: Record<string, unknown> = {
      defaultProvider: 'nope',
      defaultModels: { copilot: ' gpt-x ', 'claude-code': '', other: 'x' },
      favoriteModels: ['claude-code:opus', 'claude-code:opus', 'bad', 'copilot:claude-sonnet:1m', 42],
      defaultReasoningEffort: 'turbo',
    };
    const s = readAgentSettings((k) => values[k]);
    expect(s.defaultProvider).toBe('copilot');
    expect(s.defaultModels).toEqual({ copilot: 'gpt-x' });
    expect(s.favoriteModels).toEqual([
      { provider: 'claude-code', model: 'opus' },
      { provider: 'copilot', model: 'claude-sonnet:1m' },
    ]);
    expect(s.defaultReasoningEffort).toBe('default');
    expect(s.defaultMode).toBe('default');
    expect(readAgentSettings((k) => (k === 'defaultMode' ? 'plan' : undefined)).defaultMode).toBe('plan');
  });

  it('parses favourites and orders a model list', () => {
    expect(parseFavorite('claude-code:haiku')).toEqual({ provider: 'claude-code', model: 'haiku' });
    expect(parseFavorite(':x')).toBeUndefined();
    const models = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(orderModels(models, ['c', 'zz', 'a'])).toEqual({
      favorites: [{ id: 'c' }, { id: 'a' }],
      others: [{ id: 'b' }],
    });
  });
});
