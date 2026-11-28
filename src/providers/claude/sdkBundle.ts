// Entry of dist/claudeAgentSdk.js (S-37, esbuild.mjs): the Claude Agent SDK's
// JS only, bundled as CommonJS and loaded lazily by claudeProvider.ts. The
// SDK's own CLI binary (per-platform package) is never bundled or shipped.
export { query } from '@anthropic-ai/claude-agent-sdk';
