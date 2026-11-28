import { describe, expect, it } from 'vitest';
import {
  billingLabel,
  billingMismatch,
  newSessionMeta,
  sessionBilling,
  sessionKind,
  parseSessionFile,
  parseSessionHead,
  serializeSessionFile,
  type SessionDocument,
  type Turn,
} from './sessionFile';
import { sessionDocument } from '../index/indexDocuments';
import { TranscriptRecorder, firstExchange, historyFromTurns } from './transcript';

const NOW = new Date('2026-11-28T09:15:00.000Z');

function doc(turns: Turn[], over: Partial<SessionDocument['meta']> = {}): SessionDocument {
  return {
    meta: { ...newSessionMeta({ id: 's-1', provider: 'copilot', workItem: 'shop/SHOP-482-x', now: NOW }), ...over },
    turns,
  };
}

const TRICKY = [
  'Here is the plan.',
  '',
  '## Assistant',
  '',
  '## You',
  '',
  '````markdown',
  '```ts',
  'const a = 1;',
  '```',
  '````',
  '',
  '<!-- agentdesk:end 1 -->',
  '<!-- agentdesk:turn {"n":2,"kind":"user"} -->',
  '<!--\\ agentdesk: already escaped -->',
  '---',
  'trailing spaces   ',
  '',
].join('\n');

describe('session file format v1', () => {
  it('round-trips a reply with `## Assistant`, nested fences and fake markers exactly', () => {
    const d = doc([
      { kind: 'user', text: 'Show me ## Assistant\n```js\nx\n```', at: NOW.toISOString() },
      { kind: 'assistant', text: TRICKY, model: 'gpt-4o', at: NOW.toISOString() },
      { kind: 'user', text: '' },
      { kind: 'assistant', text: 'no trailing newline' },
    ]);
    const text = serializeSessionFile(d);
    const parsed = parseSessionFile(text);
    expect(parsed.problems).toEqual([]);
    expect(parsed.turns).toEqual(d.turns);
    expect(parsed.meta).toEqual(d.meta);
    // Stable: serializing the parsed document gives the same bytes.
    expect(serializeSessionFile({ meta: parsed.meta!, turns: parsed.turns })).toBe(text);
  });

  it('is readable markdown: title, headings, turn markers', () => {
    const text = serializeSessionFile(
      doc([
        { kind: 'user', text: 'hi' },
        { kind: 'assistant', text: 'hello' },
      ]),
    );
    expect(text).toContain('\n# New session\n');
    expect(text).toContain('<!-- agentdesk:turn {"n":1,"kind":"user"} -->\n## You\n\nhi\n<!-- agentdesk:end 1 -->');
    expect(text).toContain('## Assistant\n\nhello\n<!-- agentdesk:end 2 -->');
    expect(text).toMatch(/^---\nid: s-1\ntitle: New session\ntitleSource: auto\nworkItem: shop\/SHOP-482-x\n/);
  });

  it('round-trips every turn kind (tool, shell, fileEdit, permission, notice)', () => {
    const turns: Turn[] = [
      {
        kind: 'tool',
        callId: 'c1',
        tool: 'read_file',
        toolKind: 'read',
        title: 'Read --> checkout.ts',
        input: { path: 'src/checkout.ts', note: 'a -- b --> c' },
        ok: true,
        output: 'line 1\n```\nfenced\n```\n',
      },
      { kind: 'shell', callId: 'c2', command: 'git status --short', exitCode: 0, output: '' },
      {
        kind: 'fileEdit',
        path: 'notes.txt',
        op: 'edit',
        diff: '--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-status: draft\n+status: reviewed',
      },
      {
        kind: 'permission',
        requestId: 'r1',
        toolKind: 'edit',
        title: 'Edit notes.txt',
        path: 'notes.txt',
        decision: 'allow',
        by: 'user',
      },
      { kind: 'notice', level: 'warning', code: 'historyTrimmed', text: 'Older turns were left out.' },
    ];
    const text = serializeSessionFile(doc(turns));
    expect(text).not.toMatch(/agentdesk:turn [^\n]*--[^>]/); // no `--` inside a marker's JSON
    expect(text).toContain('````text\nline 1\n```\nfenced\n```\n\n````');
    const parsed = parseSessionFile(text);
    expect(parsed.problems).toEqual([]);
    expect(parsed.turns).toEqual(turns);
  });

  it('keeps unknown turn kinds, unknown turn fields and unknown front-matter keys', () => {
    const text =
      serializeSessionFile(doc([{ kind: 'user', text: 'q' }])).replace(
        'titleSource: auto\n',
        'titleSource: auto\nboardColor: red\n',
      ) + '\n<!-- agentdesk:turn {"n":2,"kind":"future","x":1} -->\n## Future\n\nbody\n<!-- agentdesk:end 2 -->\n';
    const withField = text.replace('{"n":1,"kind":"user"}', '{"n":1,"kind":"user","mood":"calm"}');
    const parsed = parseSessionFile(withField);
    expect(parsed.problems).toEqual([]);
    expect(parsed.meta?.extra).toEqual({ boardColor: 'red' });
    expect(parsed.turns[1]).toEqual({ kind: 'unknown', originalKind: 'future', meta: { x: 1 }, content: 'body' });
    const again = serializeSessionFile({ meta: parsed.meta!, turns: parsed.turns });
    expect(again).toContain('boardColor: red');
    expect(again).toContain('{"n":1,"kind":"user","mood":"calm"}');
    expect(again).toContain('<!-- agentdesk:turn {"n":2,"kind":"future","x":1} -->\n## future\n\nbody\n');
  });

  it('tolerates CRLF files', () => {
    const lf = serializeSessionFile(
      doc([
        { kind: 'user', text: 'a\nb' },
        { kind: 'assistant', text: 'c' },
      ]),
    );
    const parsed = parseSessionFile(lf.replace(/\n/g, '\r\n'));
    expect(parsed.problems).toEqual([]);
    expect(parsed.turns.map((t) => (t.kind === 'user' || t.kind === 'assistant' ? t.text : ''))).toEqual(['a\nb', 'c']);
  });

  it.each([
    ['a missing end marker', (t: string) => t.replace('<!-- agentdesk:end 2 -->', ''), /Turn 2 .*no end marker/],
    ['a wrong turn number', (t: string) => t.replace('"n":2', '"n":3'), /number 3, expected 2/],
    ['an end marker without a turn', (t: string) => `${t}<!-- agentdesk:end 9 -->\n`, /does not match a turn/],
    ['bad marker JSON', (t: string) => t.replace('{"n":2,"kind":"assistant"}', '{n:2'), /invalid data/],
    [
      'text outside the markers',
      (t: string) => t.replace('<!-- agentdesk:turn {"n":2', 'a note\n<!-- agentdesk:turn {"n":2'),
      /Text outside/,
    ],
    ['a missing heading', (t: string) => t.replace('## Assistant\n\n', ''), /heading/],
    ['broken front-matter', (t: string) => t.replace('id: s-1\n', ''), /Front-matter/],
  ])('reports %s as a problem (opens read-only)', (_name, breakIt, expected) => {
    const ok = serializeSessionFile(
      doc([
        { kind: 'user', text: 'q' },
        { kind: 'assistant', text: 'a' },
      ]),
    );
    const parsed = parseSessionFile(breakIt(ok));
    expect(parsed.problems.join(' ')).toMatch(expected);
  });

  it('reads a persisted transient status as idle (S-21)', () => {
    const status = (s: string) => parseSessionHead(`---\nid: a\nstatus: ${s}\n---\n`).meta?.status;
    expect(status('running')).toBe('idle');
    expect(status('needs-input')).toBe('idle');
    expect(status('done')).toBe('done');
  });

  it('reads the front-matter from a truncated head and tolerates hand edits', () => {
    const text = serializeSessionFile(doc([{ kind: 'assistant', text: 'x'.repeat(10_000) }], { summary: 'Done.' }));
    const head = parseSessionHead(text.slice(0, 600));
    expect(head.meta).toMatchObject({ id: 's-1', title: 'New session', summary: 'Done.', workItem: 'shop/SHOP-482-x' });
    const edited = parseSessionHead('---\nid: 42\ntitleSource: bogus\narchived: maybe\nfilesTouched: nope\n---\n');
    expect(edited.meta).toMatchObject({
      id: '42',
      title: 'New session',
      titleSource: 'auto',
      archived: false,
      filesTouched: [],
      provider: 'copilot',
      status: 'idle',
    });
    expect(parseSessionHead('no front-matter').warning).toBe('no front-matter');
    expect(parseSessionHead('---\nid: [\n---\n').warning).toMatch(/invalid YAML/);
  });

  it('reserves providerSessionId and billing', () => {
    const d = doc([], { providerSessionId: 'sdk-1', billing: 'anthropic' });
    expect(parseSessionFile(serializeSessionFile(d)).meta).toMatchObject({
      providerSessionId: 'sdk-1',
      billing: 'anthropic',
    });
  });

  it('round-trips the reasoning effort; files without it read as no effort', () => {
    const d = doc([], { effort: 'xhigh' });
    const text = serializeSessionFile(d);
    expect(text).toMatch(/^effort: xhigh$/m);
    const parsed = parseSessionFile(text).meta!;
    expect(parsed.effort).toBe('xhigh');
    expect(parsed.extra).toEqual({});
    expect(parseSessionFile(serializeSessionFile(doc([]))).meta!.effort).toBeUndefined();
  });

  it('round-trips the context figures; a broken value reads as none', () => {
    const d = doc([], { context: { used: 45_200, limit: 200_000 } });
    const parsed = parseSessionFile(serializeSessionFile(d)).meta!;
    expect(parsed.context).toEqual({ used: 45_200, limit: 200_000 });
    expect(parsed.extra).toEqual({});
    const broken = serializeSessionFile(doc([])).replace(/^summary: null$/m, 'summary: null\ncontext: lots');
    const head = parseSessionFile(broken);
    expect(head.problems).toEqual([]);
    expect(head.meta!.context).toBeUndefined();
  });

  it('round-trips the mode; default is omitted', () => {
    const text = serializeSessionFile(doc([], { mode: 'plan' }));
    expect(text).toMatch(/^mode: plan$/m);
    expect(parseSessionFile(text).meta!.mode).toBe('plan');
    expect(serializeSessionFile(doc([], { mode: 'default' }))).not.toMatch(/^mode:/m);
  });
});

describe('billing (S-37)', () => {
  it('records the route from the provider when a session is created', () => {
    expect(newSessionMeta({ id: 'a', provider: 'claude-code' }).billing).toBe('anthropic');
    expect(newSessionMeta({ id: 'b', provider: 'copilot' }).billing).toBe('copilot');
    expect(newSessionMeta({ id: 'c', provider: 'echo' }).billing).toBeUndefined();
    const text = serializeSessionFile({
      meta: newSessionMeta({ id: 'a', provider: 'claude-code', now: NOW }),
      turns: [],
    });
    expect(text).toMatch(/\nprovider: claude-code\n/);
    expect(text).toMatch(/\nbilling: anthropic\n/);
    expect(parseSessionHead(text).meta?.billing).toBe('anthropic');
  });

  it('infers it for older files without writing it back', () => {
    const old = '---\nid: old-1\ntitle: Old\nprovider: claude-code\n---\n# Old\n';
    const meta = parseSessionHead(old).meta!;
    expect(meta.billing).toBeUndefined();
    expect(sessionBilling(meta)).toEqual({ route: 'anthropic', inferred: true });
    expect(billingLabel(sessionBilling(meta)!)).toBe('Billed: Anthropic (inferred)');
    expect(serializeSessionFile({ meta, turns: [] })).not.toMatch(/billing/);
    // Pre-S-37 files without a provider default to copilot.
    const none = parseSessionHead('---\nid: old-2\n---\n').meta!;
    expect(billingLabel(sessionBilling(none)!)).toBe('Billed: Copilot plan (inferred)');
  });

  it('prefers the recorded route and tolerates hand-edited values', () => {
    expect(sessionBilling({ billing: 'Anthropic', provider: 'copilot' })).toEqual({
      route: 'anthropic',
      inferred: false,
    });
    expect(sessionBilling({ billing: 'paypal', provider: 'copilot' })).toEqual({ route: 'copilot', inferred: true });
    expect(sessionBilling({ provider: 'echo' })).toBeUndefined();
    expect(billingLabel({ route: 'copilot', inferred: false })).toBe('Billed: Copilot plan');
  });

  it('never lets a provider of another route continue a session', () => {
    expect(billingMismatch({ billing: 'anthropic', provider: 'claude-code' }, 'claude-code')).toBeUndefined();
    expect(billingMismatch({ provider: 'copilot' }, 'copilot')).toBeUndefined();
    expect(billingMismatch({ billing: 'anthropic', provider: 'copilot' }, 'copilot')).toMatch(
      /billed to Anthropic and a session never switches billing route/,
    );
    expect(billingMismatch({ provider: 'copilot' }, 'claude-code')).toMatch(/Copilot plan \(inferred\)/);
    expect(billingMismatch({ billing: 'anthropic' }, 'echo')).toBeUndefined();
  });
});

describe('external sessions (S-42)', () => {
  const external = (): SessionDocument => ({
    meta: {
      ...newSessionMeta({ id: 'ext-1', provider: 'vscode-claude-agent', workItem: 'shop/SHOP-482-x', now: NOW }),
      title: 'SHOP-482 in VS Code Claude Agent',
      billing: 'copilot',
      kind: 'external',
      externalAgent: 'vscode-claude',
      externalNote: 'Transcript in VS Code Chat (Claude agent sessions), not in AgentDesk.',
    },
    turns: [],
  });

  it('round-trips kind, externalAgent and externalNote with zero turns', () => {
    const d = external();
    const text = serializeSessionFile(d);
    expect(text).toMatch(/\nkind: external\nexternalAgent: vscode-claude\nexternalNote: /);
    const parsed = parseSessionFile(text);
    expect(parsed.problems).toEqual([]);
    expect(parsed.turns).toEqual([]);
    expect(parsed.meta).toEqual(d.meta);
    expect(serializeSessionFile({ meta: parsed.meta!, turns: parsed.turns })).toBe(text);
    expect(sessionKind(parsed.meta!)).toBe('external');
  });

  it('reads files without a kind (and unknown kinds) as chat, without writing one', () => {
    const meta = parseSessionHead('---\nid: old-1\ntitle: Old\n---\n# Old\n').meta!;
    expect(meta.kind).toBeUndefined();
    expect(sessionKind(meta)).toBe('chat');
    expect(serializeSessionFile({ meta, turns: [] })).not.toMatch(/kind|external/);
    expect(sessionKind({ kind: ' External ' })).toBe('external');
    expect(sessionKind({ kind: 'weird' })).toBe('chat');
  });

  it('is indexed for search like any session: title only, no turns', () => {
    const text = serializeSessionFile(external());
    const indexed = sessionDocument(
      { file: 'x.md', id: 'ext-1', title: 't', updated: '', archived: false, itemId: undefined },
      text,
    );
    expect(indexed.rows.map((r) => r.kind)).toEqual(['title']);
  });
});

describe('TranscriptRecorder', () => {
  it('records user, final assistant text, notices and turn ends', () => {
    let t = 0;
    const d = doc([]);
    const r = new TranscriptRecorder(d, () => new Date(NOW.getTime() + 1000 * t++));
    r.userMessage('hello');
    expect(r.apply({ type: 'session', sessionId: 's-1', model: 'gpt-4o', resumed: false })).toBeUndefined();
    r.apply({ type: 'textDelta', messageId: 'm1', text: 'hel' });
    r.apply({ type: 'notice', level: 'warning', text: 'trimmed', code: 'historyTrimmed' });
    r.apply({ type: 'message', messageId: 'm1', text: 'hello back' });
    expect(r.apply({ type: 'done', reason: 'completed' })).toBe('turnEnd');
    expect(d.meta.model).toBe('gpt-4o');
    expect(d.turns.map((x) => x.kind)).toEqual(['user', 'notice', 'assistant']);
    expect(d.turns[2]).toMatchObject({ kind: 'assistant', text: 'hello back', model: 'gpt-4o' });
    expect(r.hasExchange).toBe(true);

    r.userMessage('again');
    r.apply({ type: 'message', messageId: 'm2', text: 'part' });
    expect(r.apply({ type: 'done', reason: 'aborted', text: 'part' })).toBe('turnEnd');
    r.userMessage('fail');
    expect(r.apply({ type: 'error', code: 'network', message: 'offline', retryable: true })).toBe('turnEnd');
    expect(d.meta.status).toBe('error');
    expect(d.turns.slice(3).map((x) => [x.kind, 'text' in x ? x.text : ''])).toEqual([
      ['user', 'again'],
      ['assistant', 'part'],
      ['notice', 'Stopped.'],
      ['user', 'fail'],
      ['notice', 'offline'],
    ]);
  });

  it('turns transcripts into provider history, skipping failed turns', () => {
    const turns: Turn[] = [
      { kind: 'user', text: 'q1' },
      { kind: 'assistant', text: 'a1' },
      { kind: 'user', text: 'q2 failed' },
      { kind: 'notice', level: 'error', text: 'offline' },
      { kind: 'user', text: 'q3' },
      { kind: 'assistant', text: 'a3' },
    ];
    expect(historyFromTurns(turns)).toEqual([
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'q3' },
      { role: 'assistant', text: 'a3' },
    ]);
    expect(firstExchange(turns)).toEqual({ user: 'q1', assistant: 'a1' });
    expect(firstExchange([{ kind: 'user', text: 'q' }])).toBeUndefined();
  });
});
