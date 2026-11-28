// The Claude Code model list: CLI entries -> ModelInfo, the known ids, caching, fallback.
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_FALLBACK_MODELS,
  ClaudeModelCatalog,
  KNOWN_CLAUDE_MODELS,
  mapCliModels,
  type CliModelEntry,
} from './claudeModels';

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

/** What CLI 2.1.273 answers (supportedModels(), recorded on the dev machine). */
const CLI_2_1_273: CliModelEntry[] = [
  {
    value: 'default',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Default (recommended)',
    description: 'Sonnet 5 · Efficient for routine tasks',
    supportsEffort: true,
    supportedEffortLevels: ALL,
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Sonnet',
    description: 'Sonnet 5 · Efficient for routine tasks',
    supportsEffort: true,
    supportedEffortLevels: ALL,
  },
  {
    value: 'claude-fable-5-1[1m]',
    resolvedModel: 'claude-fable-5-1',
    displayName: 'Fable',
    description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks',
    supportsEffort: true,
    supportedEffortLevels: ALL,
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5',
    displayName: 'Opus',
    description: 'Opus 5 · Best for everyday, complex tasks',
    supportsEffort: true,
    supportedEffortLevels: ALL,
  },
  {
    value: 'haiku',
    resolvedModel: 'claude-haiku-4-5-20251001',
    displayName: 'Haiku',
    description: 'Haiku 4.5 · Fastest for quick answers',
  },
];

describe('mapCliModels', () => {
  it('labels the CLI entries from their own data, carries the effort levels and adds the current ids', () => {
    const { models, aliasesOutdated } = mapCliModels(CLI_2_1_273);
    expect(models.map((m) => [m.id, m.label])).toEqual([
      ['default', 'Default (Sonnet 5)'],
      ['sonnet', 'Sonnet (Sonnet 5)'],
      ['claude-fable-5-1[1m]', 'Fable (Fable 5.1, 1M context)'],
      ['opus', 'Opus (Opus 5)'],
      ['haiku', 'Haiku (Haiku 4.5)'],
      ['claude-opus-5-5', 'Opus 5.5'],
      ['claude-sonnet-5-5', 'Sonnet 5.5'],
      ['claude-haiku-5-5', 'Haiku 5.5'],
      ['claude-fable-5-2', 'Fable 5.2'],
    ]);
    expect(models[0]).toMatchObject({ family: 'claude-sonnet-5', efforts: ALL });
    // No effort data and no `supportsEffort`: the model has none.
    expect(models[4]).toMatchObject({ family: 'claude-haiku-4-5', efforts: [] });
    expect(models[5]!.efforts).toBeUndefined();
    expect(aliasesOutdated).toBe(true);
  });

  it('adds no second entry for a model an alias already resolves to; a current CLI is not outdated', () => {
    const { models, aliasesOutdated } = mapCliModels([
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best' },
      { value: 'default', resolvedModel: 'claude-sonnet-5-5', displayName: 'Default (recommended)' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Sonnet 5.5 · x' },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5-20261001', displayName: 'Haiku', description: 'Haiku 5.5' },
      { value: 'claude-fable-5-2[1m]', resolvedModel: 'claude-fable-5-2', displayName: 'Fable' },
    ]);
    expect(models.map((m) => m.id)).toEqual(['default', 'opus', 'sonnet', 'haiku', 'claude-fable-5-2[1m]']);
    expect(models[0]!.label).toBe('Default (claude-sonnet-5-5)');
    expect(aliasesOutdated).toBe(false);
  });

  it('skips broken and duplicate entries', () => {
    const { models } = mapCliModels([
      { value: '' },
      { value: 'opus', displayName: 'Opus' },
      { value: 'opus', displayName: 'Opus again' },
      null as unknown as CliModelEntry,
    ]);
    expect(models.filter((m) => m.id === 'opus')).toEqual([{ id: 'opus', label: 'Opus', efforts: [] }]);
    expect(models).toHaveLength(1 + KNOWN_CLAUDE_MODELS.length);
  });

  it('the fallback list has the aliases and the current ids', () => {
    expect(CLAUDE_FALLBACK_MODELS.map((m) => m.id)).toEqual([
      'default',
      'sonnet',
      'opus',
      'haiku',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ]);
  });
});

describe('ClaudeModelCatalog', () => {
  it('probes once per executable + version', async () => {
    const calls: string[] = [];
    const c = new ClaudeModelCatalog({
      probe: async (exe) => {
        calls.push(exe);
        return CLI_2_1_273;
      },
    });
    const [a, b] = await Promise.all([c.get('C:\\claude.exe', '2.1.273'), c.get('c:\\CLAUDE.exe', '2.1.273')]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ fromCli: true, version: '2.1.273', aliasesOutdated: true });
    await c.get('C:\\claude.exe', '2.1.300');
    expect(calls).toHaveLength(2);
  });

  it('falls back on failure, empty answer or timeout, and probes again only after a while', async () => {
    let t = 0;
    let calls = 0;
    const warnings: string[] = [];
    const c = new ClaudeModelCatalog({
      probe: async () => {
        calls++;
        return [];
      },
      now: () => t,
      log: { info: () => undefined, warn: (m) => warnings.push(m) },
    });
    const r = await c.get('claude', '1');
    expect(r).toMatchObject({ fromCli: false, aliasesOutdated: false });
    expect(r.models.map((m) => m.id)).toEqual(CLAUDE_FALLBACK_MODELS.map((m) => m.id));
    expect(warnings[0]).toMatch(/listed no models\); using the built-in list/);
    await c.get('claude', '1');
    expect(calls).toBe(1);
    t = 5 * 60_000;
    await c.get('claude', '1');
    expect(calls).toBe(2);

    const hanging = new ClaudeModelCatalog({ probe: () => new Promise<never>(() => undefined), timeoutMs: 1 });
    const h = await hanging.get('claude', '1');
    expect(h.fromCli).toBe(false);
  }, 10_000);
});
