// Reasoning effort on the Copilot SDK: the create option
// `inference.reasoningEffort` and `session.setModel(model, { reasoningEffort })`,
// mapped to the levels the model lists; nothing for Auto or models without it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type * as SdkModule from '@microsoft/copilot-sdk';
import type { AgentSession, StartSessionOptions } from '../types';
import { CopilotSdkProvider } from './copilotSdkProvider';

const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-effort-')));
afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

interface Config {
  inference?: { reasoningEffort?: string };
  events: { onEvent(e: { type: string; data?: unknown }): void };
}

const MODELS = [
  {
    id: 'gpt-5',
    name: 'GPT-5',
    capabilities: { supports: { reasoningEffort: true } },
    supportedReasoningEfforts: ['low', 'medium', 'high'],
  },
  { id: 'gpt-4o', name: 'GPT-4o', capabilities: { supports: { reasoningEffort: false } } },
];

function fakeSdk() {
  const configs: Config[] = [];
  const setModel: [string, unknown][] = [];
  class CopilotClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async getAuthStatus() {
      return { isAuthenticated: true };
    }
    async listModels() {
      return MODELS;
    }
    async createSession(config: Config) {
      configs.push(config);
      return {
        sessionId: `sdk-${configs.length}`,
        send: async () => {
          // The turn ends at once.
          setTimeout(() => config.events.onEvent({ type: 'session.idle', data: {} }), 0);
          return 'msg';
        },
        abort: async () => undefined,
        disconnect: async () => undefined,
        setModel: async (model: string, options?: unknown) => void setModel.push([model, options]),
      };
    }
  }
  const sdk = { CopilotClient, RuntimeConnection: { forSpawnedStdio: () => ({}) } } as unknown as typeof SdkModule;
  return { sdk, configs, setModel };
}

const opts = (extra: Partial<StartSessionOptions> = {}): StartSessionOptions => ({
  cwd,
  extraReadDirs: [],
  systemContext: 'ctx',
  ...extra,
});

async function setup() {
  const f = fakeSdk();
  const p = new CopilotSdkProvider({ load: async () => f.sdk });
  const models = await p.listModels();
  return { ...f, p, models };
}

const send = (s: AgentSession) => s.send('hi');

describe('Copilot SDK reasoning effort', () => {
  it('lists each model with its effort levels (Auto and unsupported: none)', async () => {
    const { p, models } = await setup();
    expect(models).toEqual([
      { id: 'auto', label: 'Auto', efforts: [] },
      { id: 'gpt-5', label: 'GPT-5', efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-4o', label: 'GPT-4o', efforts: [] },
    ]);
    await p.dispose();
  });

  it('starts with the mapped effort; xhigh/max become the highest the model has', async () => {
    const { p, configs } = await setup();
    await p.startSession(opts({ model: 'gpt-5', effort: 'medium' }));
    await p.startSession(opts({ model: 'gpt-5', effort: 'max' }));
    await p.startSession(opts({ model: 'gpt-4o', effort: 'high' }));
    await p.startSession(opts({ model: 'auto', effort: 'high' }));
    await p.startSession(opts({ model: 'gpt-5' }));
    expect(configs.map((c) => c.inference?.reasoningEffort)).toEqual([
      'medium',
      'high',
      undefined,
      undefined,
      undefined,
    ]);
    await p.dispose();
  });

  it('a change mid-session calls setModel with the mapped effort before the next message', async () => {
    const { p, setModel } = await setup();
    const s = await p.startSession(opts({ model: 'gpt-5' }));
    await send(s);
    s.setEffort!('xhigh');
    await send(s);
    expect(setModel).toEqual([['gpt-5', { reasoningEffort: 'high' }]]);
    s.setModel!('gpt-4o');
    await send(s);
    expect(setModel.at(-1)).toEqual(['gpt-4o', undefined]);
    await p.dispose();
  });

  it('on Auto an effort change sends nothing', async () => {
    const { p, setModel } = await setup();
    const s = await p.startSession(opts({ model: 'auto' }));
    s.setEffort!('low');
    await send(s);
    expect(setModel).toEqual([]);
    await p.dispose();
  });
});
