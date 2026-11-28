// Entry of dist/claudeAgentSdk.js (S-37, esbuild.mjs): the Claude Agent SDK's
// JS only, bundled as CommonJS and loaded lazily by claudeProvider.ts. The
// SDK's own CLI binary (per-platform package) is never bundled or shipped.
// S-38: `getSessionInfo` checks a session exists before resuming it.
export { getSessionInfo, query } from '@anthropic-ai/claude-agent-sdk';
