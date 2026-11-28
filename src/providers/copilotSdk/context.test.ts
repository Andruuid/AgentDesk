// Shapes from @microsoft/copilot-sdk 2.0.4: UsageInfoData (generated/session-events.d.ts)
// and SessionContextAttribution (generated/rpc.d.ts).
import { describe, expect, it } from 'vitest';
import { CopilotEventMapper, contextFromAttribution } from './eventMapper';

describe('Copilot context window', () => {
  it('maps session.usage_info, skipping sub-agent windows', () => {
    const m = new CopilotEventMapper('s', false);
    const data = {
      currentTokens: 30_000,
      tokenLimit: 128_000,
      messagesLength: 4,
      systemTokens: 5_000,
      toolDefinitionsTokens: 0,
      conversationTokens: 25_000,
    };
    expect(m.map({ type: 'session.usage_info', data })).toEqual([
      {
        type: 'context',
        usedTokens: 30_000,
        limitTokens: 128_000,
        categories: [
          { id: 'systemPrompt', name: 'System prompt', tokens: 5_000 },
          { id: 'messages', name: 'Messages', tokens: 25_000 },
          { id: 'freeSpace', name: 'Free space', tokens: 98_000 },
        ],
      },
    ]);
    expect(m.map({ type: 'session.usage_info', data, agentId: 'sub-1' })).toEqual([]);
  });

  it('maps getContextAttribution buckets; null (uninitialized) gives nothing', () => {
    expect(
      contextFromAttribution({
        totalTokens: 20_000,
        limit: 128_000,
        categories: {
          systemPrompt: 4_000,
          customInstructions: 0,
          systemTools: 6_000,
          mcpTools: 0,
          messages: 10_000,
          freeSpace: 90_000,
          buffer: 18_000,
        },
      }),
    ).toEqual({
      type: 'context',
      usedTokens: 20_000,
      limitTokens: 128_000,
      categories: [
        { id: 'systemPrompt', name: 'System prompt', tokens: 4_000 },
        { id: 'systemTools', name: 'System tools', tokens: 6_000 },
        { id: 'messages', name: 'Messages', tokens: 10_000 },
        { id: 'freeSpace', name: 'Free space', tokens: 90_000 },
        { id: 'buffer', name: 'Buffer', tokens: 18_000 },
      ],
    });
    expect(contextFromAttribution(null)).toBeUndefined();
  });
});
