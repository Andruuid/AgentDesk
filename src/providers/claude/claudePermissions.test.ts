// S-38: Claude Code's `canUseTool` through AgentDesk's PermissionBroker,
// against a scripted fake `query()` (the CLI calls canUseTool after the
// assistant's tool_use block and writes the file only after "allow").
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { checkWrite, flagReason } from '../../core/safety/vaultLeakDetector';
import type { AgentEvent, AgentSession, StartSessionOptions } from '../types';
import { claudeToolKind, decideClaudeTool, plannedContent } from './claudePermissionPolicy';
import { ClaudeCodeProvider } from './claudeProvider';
import { OK_CLI, scriptedSdk, sdkMsg, type Script } from './fakeClaudeSdk.testkit';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-s38-')));
const cwd = path.join(root, 'repo');
const vault = path.join(root, 'vault');
const context = path.join(vault, 'context');
const notes = path.join(cwd, 'notes.txt');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(context, { recursive: true });
fs.writeFileSync(path.join(context, 'ticket.md'), 'ticket');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => fs.writeFileSync(notes, 'status: draft\n'));

const opts: StartSessionOptions = { cwd, extraReadDirs: [context], systemContext: 'ctx', model: 'haiku' };

/** Each prompt names a tool call: `edit <file>`, `bash <command>`. */
const script: Script = async function* (prompt, q) {
  yield sdkMsg.init(q);
  const [verb, ...rest] = prompt.split(' ');
  const arg = rest.join(' ');
  const id = `t${Math.random().toString(36).slice(2, 8)}`;
  if (verb === 'edit') {
    const input = { file_path: arg, old_string: 'draft', new_string: 'reviewed' };
    yield sdkMsg.toolUse(q, id, 'Edit', input);
    const r = await q.canUseTool('Edit', input, id);
    if (r.behavior === 'allow') {
      const original = fs.existsSync(arg) ? fs.readFileSync(arg, 'utf8') : '';
      fs.writeFileSync(arg, original.replace('draft', 'reviewed'));
      yield sdkMsg.toolResult(q, id, 'The file has been updated.', false, {
        filePath: arg,
        oldString: 'draft',
        newString: 'reviewed',
        originalFile: original,
        structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-status: draft', '+status: reviewed'] },
        ],
      });
    } else {
      yield sdkMsg.toolResult(q, id, r.message ?? 'denied', true);
    }
  } else if (verb === 'bash') {
    const input = { command: arg, description: 'Copy the ticket' };
    yield sdkMsg.toolUse(q, id, 'Bash', input);
    const r = await q.canUseTool('Bash', input, id);
    yield sdkMsg.toolResult(q, id, r.behavior === 'allow' ? 'copied' : (r.message ?? ''), r.behavior !== 'allow', {
      stdout: 'copied',
      stderr: '',
      interrupted: false,
    });
  }
  yield sdkMsg.text(q, 'm_end', 'done');
  yield sdkMsg.result(q);
};

async function open() {
  const { sdk, queries } = scriptedSdk(script);
  const p = new ClaudeCodeProvider({ load: async () => sdk, check: async () => OK_CLI as never });
  const s = await p.startSession(opts);
  const events: AgentEvent[] = [];
  s.events((e) => events.push(e));
  return { p, s, events, queries };
}

/** Answers every prompt with `decide` as soon as it shows; records the file content seen at prompt time. */
function answer(
  s: AgentSession,
  events: AgentEvent[],
  decide: (e: Extract<AgentEvent, { type: 'permission' }>) => 'allow' | 'allowAlways' | 'deny',
) {
  const seen: string[] = [];
  s.events((e) => {
    if (e.type !== 'permission') return;
    seen.push(fs.readFileSync(notes, 'utf8'));
    queueMicrotask(() => s.respond(e.requestId, decide(e)));
  });
  return seen;
}

describe('Claude Code permissions (S-38)', () => {
  it('an edit shows the inline prompt and runs only after Approve, with a pre-edit snapshot (AC1)', async () => {
    const { p, s, events } = await open();
    const seen = answer(s, events, () => 'allow');
    await s.send(`edit ${notes}`);
    expect(seen).toEqual(['status: draft\n']); // unchanged while the prompt was open
    expect(fs.readFileSync(notes, 'utf8')).toBe('status: reviewed\n');
    const types = events.map((e) => e.type).filter((t) => t !== 'textDelta');
    expect(types).toEqual([
      'turnStart',
      'session',
      'toolCall',
      'permission',
      'permissionResolved',
      'toolResult',
      'fileEdit',
      'message',
      'usage',
      'done',
    ]);
    expect(events.find((e) => e.type === 'toolCall')).toMatchObject({
      tool: 'Edit',
      kind: 'edit',
      title: `Edit ${notes}`,
    });
    const prompt = events.find((e) => e.type === 'permission');
    expect(prompt).toMatchObject({ kind: 'edit', path: notes, canAlwaysAllow: true });
    expect(prompt?.type === 'permission' && prompt.diff).toMatch(/-status: draft\n\+status: reviewed/);
    expect(events.find((e) => e.type === 'fileEdit')).toMatchObject({
      path: notes,
      op: 'edit',
      phase: 'applied',
      before: 'status: draft\n',
      after: 'status: reviewed\n',
    });
    await p.dispose();
  });

  it('Deny leaves the file alone and tells Claude; no file edit is reported', async () => {
    const { p, s, events } = await open();
    answer(s, events, () => 'deny');
    await s.send(`edit ${notes}`);
    expect(fs.readFileSync(notes, 'utf8')).toBe('status: draft\n');
    expect(events.find((e) => e.type === 'toolResult')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/denied/),
    });
    expect(events.some((e) => e.type === 'fileEdit')).toBe(false);
    await p.dispose();
  });

  it('"Always" is AgentDesk\'s session rule per kind, never a Claude rule; vault requests are flagged and still asked (AC3)', async () => {
    const { p, s, events } = await open();
    // The chat's vault flagger (S-24), here with the same detector.
    s.permissions!.addFlagger((r) =>
      flagReason(checkWrite({ path: r.path, command: r.command }, { vaultRoot: vault })),
    );
    answer(s, events, () => 'allowAlways');
    await s.send(`edit ${notes}`);
    fs.writeFileSync(notes, 'status: draft\n');
    events.length = 0;
    await s.send(`edit ${notes}`);
    expect(events.some((e) => e.type === 'permission')).toBe(false);
    expect(events.find((e) => e.type === 'permissionResolved')).toMatchObject({
      by: 'rule',
      decision: 'allow',
      kind: 'edit',
    });
    // A write into the vault: flagged, "Always" not offered and not applied.
    const inVault = path.join(context, 'ticket.md');
    events.length = 0;
    await s.send(`edit ${inVault}`);
    expect(events.find((e) => e.type === 'permission')).toMatchObject({
      flag: 'writes into the vault',
      canAlwaysAllow: false,
    });
    // A shell command naming a vault path: flagged too.
    events.length = 0;
    await s.send(`bash cp ${inVault} ${cwd}`);
    expect(events.find((e) => e.type === 'toolCall')).toMatchObject({ kind: 'shell', title: 'Copy the ticket' });
    expect(events.find((e) => e.type === 'permission')).toMatchObject({
      kind: 'shell',
      flag: 'names a vault path',
      canAlwaysAllow: false,
    });
    // Claude never got a permission update ("don't ask again").
    await p.dispose();
  });

  it('reads of the context folder are allowed by rule (AC2); other reads ask', async () => {
    const { p, s, events } = await open();
    const session = s as unknown as {
      canUseTool: (n: string, i: Record<string, unknown>, o?: object) => Promise<{ behavior: string }>;
    };
    expect(await session.canUseTool('Read', { file_path: path.join(context, 'ticket.md') })).toMatchObject({
      behavior: 'allow',
    });
    expect(events.at(-1)).toMatchObject({ type: 'permissionResolved', by: 'rule', decision: 'allow', kind: 'read' });
    const outside = session.canUseTool('Read', { file_path: path.join(root, 'secret.txt') }, { toolUseID: 'r1' });
    while (events.at(-1)?.type !== 'permission') await new Promise((r) => setImmediate(r));
    expect(events.at(-1)).toMatchObject({ type: 'permission', kind: 'read', path: path.join(root, 'secret.txt') });
    // Stop denies the open prompt.
    await s.abort();
    expect(await outside).toMatchObject({ behavior: 'deny' });
    await p.dispose();
  });
});

describe('decideClaudeTool', () => {
  const policy = new PathPolicy({ readRoots: [cwd, context], writeRoots: [cwd] });
  const deps = (decision: 'allow' | 'deny' = 'allow') => {
    const asked: unknown[] = [];
    return {
      asked,
      d: {
        policy,
        cwd,
        ask: async (r: unknown) => (asked.push(r), decision),
        emit: () => undefined,
        nextId: () => 'r1',
      },
    };
  };

  it('classifies tools by kind, not exact name', () => {
    expect(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].map(claudeToolKind)).toEqual([
      'edit',
      'edit',
      'edit',
      'edit',
    ]);
    expect(['Bash', 'PowerShell', 'pwsh'].map(claudeToolKind)).toEqual(['shell', 'shell', 'shell']);
    expect(
      ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'mcp__gh__issue', 'TodoWrite'].map(claudeToolKind),
    ).toEqual(['read', 'search', 'search', 'web', 'web', 'mcp', 'other']);
  });

  it('a Write of a new file is a create with the content for the flaggers; a Write never sends updatedPermissions', async () => {
    const { d, asked } = deps();
    const file = path.join(cwd, 'new.md');
    const out = await decideClaudeTool(
      { toolName: 'Write', input: { file_path: file, content: 'hi' }, toolUseID: 'w1' },
      d,
    );
    expect(out.result).toEqual({ behavior: 'allow', updatedInput: { file_path: file, content: 'hi' } });
    expect(out.proposed).toEqual({ path: file, after: 'hi' });
    expect(asked[0]).toMatchObject({ kind: 'edit', title: `Create ${file}`, content: 'hi', callId: 'w1' });
  });

  it('web, MCP and shell ask; suppressAlwaysAllowRule hides "Always"; denial carries a message', async () => {
    const { d, asked } = deps('deny');
    const r = await decideClaudeTool(
      { toolName: 'WebFetch', input: { url: 'https://x.test' }, suppressAlwaysAllowRule: true },
      d,
    );
    expect(r.result).toMatchObject({ behavior: 'deny', message: expect.stringMatching(/denied/) });
    expect(asked[0]).toMatchObject({ kind: 'web', title: 'Fetch https://x.test', canAlwaysAllow: false });
    await decideClaudeTool({ toolName: 'mcp__github__create_issue', input: {} }, d);
    expect(asked[1]).toMatchObject({ kind: 'mcp', title: 'Use github/create_issue' });
    await decideClaudeTool({ toolName: 'PowerShell', input: { command: 'Remove-Item x' }, blockedPath: '..\\out' }, d);
    expect(asked[2]).toMatchObject({ kind: 'shell', command: 'Remove-Item x', paths: [path.resolve(cwd, '..\\out')] });
  });

  it('plans Edit (first / all occurrences) and MultiEdit content', () => {
    expect(plannedContent('Edit', { old_string: 'a', new_string: 'b' }, 'a a')).toBe('b a');
    expect(plannedContent('Edit', { old_string: 'a', new_string: 'b', replace_all: true }, 'a a')).toBe('b b');
    expect(plannedContent('Edit', { old_string: 'zz', new_string: 'b' }, 'a')).toBeUndefined();
    expect(
      plannedContent(
        'MultiEdit',
        {
          edits: [
            { old_string: 'a', new_string: 'b' },
            { old_string: 'c', new_string: '$&' },
          ],
        },
        'ac',
      ),
    ).toBe('b$&');
  });
});
