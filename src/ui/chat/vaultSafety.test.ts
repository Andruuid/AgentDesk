import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PermissionBroker } from '../../core/agent/permissionBroker';
import { runGit } from '../../core/git/gitExec';
import { VaultFingerprints } from '../../core/safety/vaultFingerprints';
import type { AgentEvent, AgentSession } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import { ClaudeCodeProvider } from '../../providers/claude/claudeProvider';
import { OK_CLI, scriptedSdk, sdkMsg, type Script } from '../../providers/claude/fakeClaudeSdk.testkit';
import { VaultSafetyModule } from './vaultSafety';

const ticket = Array.from(
  { length: 20 },
  (_, i) => `Ticket line ${i + 1}: keep the basket after the session expired.`,
).join('\n');

let template: string;
let tmp: string;
let repo: string;
let vault: string;
let ctxDir: string;

// One committed repo for the whole file, copied per test: three `git`
// spawns per test were the slow part under a loaded parallel run.
beforeAll(async () => {
  template = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-vsafe-tpl-')));
  await fs.mkdir(path.join(template, 'docs'), { recursive: true });
  await fs.writeFile(path.join(template, 'readme.md'), 'hello\n');
  await fs.writeFile(path.join(template, 'docs', '.keep'), '');
  execFileSync('git', ['init', '-q', template], { windowsHide: true });
  execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'add', '.'], { cwd: template });
  execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'i'], {
    cwd: template,
  });
});

afterAll(async () => {
  await fs.rm(template, { recursive: true, force: true });
});

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-vsafe-')));
  repo = path.join(tmp, 'repo');
  vault = path.join(tmp, 'vault');
  ctxDir = path.join(vault, 'projects', 'p', 'items', 'i', 'context');
  await fs.cp(template, repo, { recursive: true });
  await fs.mkdir(ctxDir, { recursive: true });
  await fs.writeFile(path.join(ctxDir, 'ticket.md'), ticket.replace(/\n/g, '\r\n'));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Waits (without a fixed delay) until `cond` holds; the test's own timeout bounds it. */
async function until(cond: () => boolean): Promise<void> {
  while (!cond()) await new Promise((r) => setImmediate(r));
}

function setup(cwd: string | undefined = repo, session?: Pick<AgentSession, 'permissions'>) {
  const events: AgentEvent[] = [];
  const broker = new PermissionBroker({ emit: (e) => events.push(e), idPrefix: 's1' });
  const posts: HostToWebview[] = [];
  const recorded: { file: string; created: boolean; source: string; before: unknown }[] = [];
  const trashed: string[] = [];
  const m = new VaultSafetyModule({
    session: session ?? { permissions: broker },
    cwd,
    vaultRoot: () => vault,
    contextDirs: () => [ctxDir],
    fingerprints: new VaultFingerprints(),
    filesTouched: { record: (file, created, before, source) => void recorded.push({ file, created, source, before }) },
    view: { post: (msg) => posts.push(msg) },
    git: runGit,
    trash: async (file) => {
      trashed.push(file);
      await fs.rm(file);
    },
    log: { error: () => undefined },
  });
  return { m, broker, events, posts, recorded, trashed };
}

describe('VaultSafetyModule', () => {
  it('flags writes into the vault and vault content in permission prompts, also with "Always" (AC1, AC2, AC4)', async () => {
    const { broker, events } = setup();
    const first = broker.request({
      kind: 'edit',
      tool: 'propose_edit',
      title: 'Edit a',
      path: path.join(repo, 'a.ts'),
      content: 'x',
    });
    await until(() => broker.pendingIds.length > 0); // the content check is async
    broker.respond(broker.pendingIds[0]!, 'allowAlways');
    await first;
    const intoVault = broker.request({
      kind: 'edit',
      tool: 'propose_edit',
      title: 'Edit',
      path: path.join(vault, 'x.md'),
    });
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'writes into the vault', canAlwaysAllow: false });
    broker.respond(broker.pendingIds[0]!, 'deny');
    await intoVault;
    const copy = broker.request({
      kind: 'edit',
      tool: 'propose_edit',
      title: 'Create docs/ticket.md',
      path: path.join(repo, 'docs', 'ticket.md'),
      content: ticket,
    });
    await until(() => broker.pendingIds.length > 0);
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'copies vault file ticket.md' });
    broker.respond(broker.pendingIds[0]!, 'allow');
    expect(await copy).toBe('allow');
  });

  it('S-36: flags a shell request whose SDK-found paths are in the vault, and a multi-file edit into it', () => {
    const { broker, events } = setup();
    void broker.request({
      kind: 'shell',
      tool: 'shell',
      title: 'Run cp',
      command: 'cp ticket.md ../repo/docs/',
      paths: [path.join(ctxDir, 'ticket.md'), path.join(repo, 'docs')],
    });
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'names a vault path', canAlwaysAllow: false });
    void broker.request({
      kind: 'edit',
      tool: 'write',
      title: 'Edit 2 files',
      path: path.join(repo, 'a.ts'),
      paths: [path.join(vault, 'notes.md')],
    });
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'writes into the vault' });
    broker.dispose();
  });

  it('S-36: an edit reported only afterwards (no before-content) stays in the git check, as source git', async () => {
    const { m, recorded } = setup();
    await m.beforeSend();
    await fs.writeFile(path.join(repo, 'readme.md'), 'changed by the SDK\n');
    m.onEvent({ type: 'fileEdit', path: path.join(repo, 'readme.md'), op: 'edit', phase: 'applied', diff: '' });
    m.onEvent({ type: 'done', reason: 'completed' });
    await m.checked;
    expect(recorded).toEqual([
      { file: path.join(repo, 'readme.md'), created: false, source: 'git', before: { text: 'hello\n' } },
    ]);
  });

  it('finds a vault file copied during the turn, adds it to files touched and offers Delete / Keep (AC5)', async () => {
    const { m, posts, recorded, trashed } = setup();
    await m.beforeSend();
    // A shell `cp` during the turn, plus an edit the agent reported itself.
    await fs.writeFile(path.join(repo, 'docs', 'ticket.md'), ticket);
    await fs.writeFile(path.join(repo, 'readme.md'), 'hello again\n');
    await fs.writeFile(path.join(repo, 'reported.ts'), 'x');
    m.onEvent({ type: 'fileEdit', path: path.join(repo, 'reported.ts'), op: 'create', phase: 'applied' });
    m.onEvent({ type: 'done', reason: 'completed' });
    await m.checked;
    const byName = recorded.map((r) => `${path.basename(r.file)} ${r.created} ${r.source}`).sort();
    expect(byName).toEqual(['readme.md false git', 'ticket.md true git']);
    expect(recorded.find((r) => r.file.endsWith('readme.md'))!.before).toEqual({ text: 'hello\n' });
    const notices = posts.filter((p) => p.type === 'vaultCopy');
    expect(notices).toHaveLength(1);
    const n = notices[0]!.type === 'vaultCopy' ? notices[0]!.notice : undefined;
    expect(n).toMatchObject({
      path: path.join('docs', 'ticket.md'),
      reason: 'copies vault file ticket.md',
      state: 'pending',
    });
    m.onWebviewMessage({ type: 'vaultCopyAction', id: n!.id, action: 'delete' });
    await until(() => posts.at(-1)?.type === 'vaultCopy' && JSON.stringify(posts.at(-1)).includes('"deleted"'));
    expect(trashed).toHaveLength(1);
    expect(posts.at(-1)).toMatchObject({ type: 'vaultCopy', notice: { id: n!.id, state: 'deleted' } });
    // Reload re-posts the notice.
    posts.length = 0;
    m.onReady();
    expect(posts).toHaveLength(1);
  });

  it('reports already-modified files only when they change again, and skips a cwd without a repo (AC6)', async () => {
    await fs.writeFile(path.join(repo, 'docs', 'ticket.md'), ticket);
    const { m, posts, recorded } = setup();
    await m.beforeSend();
    m.onEvent({ type: 'done', reason: 'completed' });
    await m.checked;
    expect(recorded).toEqual([]);
    expect(posts).toEqual([]);

    const plain = path.join(tmp, 'plain');
    await fs.mkdir(plain);
    if ((await runGit(['rev-parse', '--show-toplevel'], plain)).code === 0) return;
    const s2 = setup(plain);
    expect(await s2.m.beforeSend()).toBeUndefined();
    await fs.writeFile(path.join(plain, 'ticket.md'), ticket);
    s2.m.onEvent({ type: 'done', reason: 'completed' });
    await s2.m.checked;
    expect(s2.recorded).toEqual([]);
  });
  it('S-38: in a Claude Code session a shell command naming the vault is flagged, and the copy it made gets the notice at turn end', async () => {
    const source = path.join(ctxDir, 'ticket.md');
    const script: Script = async function* (_prompt, q) {
      yield sdkMsg.init(q);
      const input = { command: `Copy-Item ${source} docs/` };
      yield sdkMsg.toolUse(q, 'b1', 'PowerShell', input);
      const r = await q.canUseTool('PowerShell', input, 'b1');
      if (r.behavior === 'allow') await fs.writeFile(path.join(repo, 'docs', 'ticket.md'), ticket);
      yield sdkMsg.toolResult(q, 'b1', '', r.behavior !== 'allow');
      yield sdkMsg.text(q, 'm1', 'Copied.');
      yield sdkMsg.result(q);
    };
    const provider = new ClaudeCodeProvider({
      load: async () => scriptedSdk(script).sdk,
      check: async () => OK_CLI as never,
    });
    const session = await provider.startSession({ cwd: repo, extraReadDirs: [ctxDir], systemContext: '' });
    const { m, posts, recorded } = setup(repo, session);
    const flags: (string | undefined)[] = [];
    session.events((e) => {
      m.onEvent(e);
      if (e.type === 'permission') {
        flags.push(e.flag);
        session.respond(e.requestId, 'allowAlways');
      }
    });
    await m.beforeSend();
    await session.send('copy the ticket');
    await m.checked;
    expect(flags).toEqual(['names a vault path']);
    expect(recorded.map((r) => `${path.basename(r.file)} ${r.created} ${r.source}`)).toEqual(['ticket.md true git']);
    expect(posts.find((p) => p.type === 'vaultCopy')).toMatchObject({
      notice: { path: path.join('docs', 'ticket.md'), reason: 'copies vault file ticket.md' },
    });
    await provider.dispose();
  });
});
