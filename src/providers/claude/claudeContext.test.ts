// Shapes from sdk.d.ts: SDKControlGetContextUsageResponse and SDKResultMessage.modelUsage.
import { describe, expect, it } from 'vitest';
import { contextFromResult, contextFromUsage } from './claudeEventMapper';

describe('Claude context window', () => {
  it('maps getContextUsage: zero-token and deferred rows dropped, free space and buffer kept', () => {
    expect(
      contextFromUsage({
        totalTokens: 45_200,
        maxTokens: 200_000,
        categories: [
          { id: 'system_prompt', name: 'System prompt', tokens: 3_100, kind: 'used' },
          { id: 'mcp_tools', name: 'MCP tools', tokens: 0, kind: 'used' },
          { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 9_000, kind: 'deferred' },
          { id: 'messages', name: 'Messages', tokens: 42_100, kind: 'used' },
          { id: 'free_space', name: 'Free space', tokens: 121_800, kind: 'free' },
          { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
        ],
      }),
    ).toEqual({
      type: 'context',
      usedTokens: 45_200,
      limitTokens: 200_000,
      categories: [
        { id: 'system_prompt', name: 'System prompt', tokens: 3_100 },
        { id: 'messages', name: 'Messages', tokens: 42_100 },
        { id: 'free_space', name: 'Free space', tokens: 121_800 },
        { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33_000 },
      ],
    });
    expect(contextFromUsage({ totalTokens: 10, maxTokens: 0 })).toBeUndefined();
  });

  it('falls back to the result: input + cache tokens against the model contextWindow', () => {
    const result = {
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 12, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 },
      modelUsage: {
        'claude-haiku-4-5': { contextWindow: 200_000 },
        'claude-opus-4-7': { contextWindow: 1_000_000 },
      },
    };
    expect(contextFromResult(result, 'claude-haiku-4-5')).toEqual({
      type: 'context',
      usedTokens: 42_012,
      limitTokens: 200_000,
    });
    expect(contextFromResult(result, undefined)).toMatchObject({ limitTokens: 1_000_000 });
    expect(contextFromResult({ type: 'result', usage: { input_tokens: 5 } })).toBeUndefined();
  });
});
