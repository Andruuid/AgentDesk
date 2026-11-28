// Resuming a Claude Code session (S-38). Pure apart from the injected SDK
// lookup (`getSessionInfo` of `@anthropic-ai/claude-agent-sdk` 0.3.332,
// which reads the CLI's session files under `~/.claude/projects/`).
//
// Claude Code keeps each session's transcript per project folder (the cwd
// it ran in). On reopen:
// - known in this cwd -> `resume: providerSessionId` (the model remembers).
// - known, but under another cwd (the worktree moved, the repo was cloned
//   elsewhere) -> a warning notice, and a new Claude session that gets the
//   saved transcript as context (Claude would not find the old one here).
// - unknown (deleted, another machine, a session that never ran a turn) ->
//   the saved transcript goes to a new Claude session as context, with a
//   notice; with no saved turns it simply starts under the same id.
// - the lookup is missing or fails -> try `resume`; the session falls back
//   to a replay if the CLI then says it has no such conversation
//   (`isUnknownSession`).
// A replay gets a fresh id, which becomes the front-matter's
// `providerSessionId`.

import { pathKey } from '../../core/vault/sessionRepo';
import type { HistoryTurn } from '../types';

/** The part of `SDKSessionInfo` this module reads. */
export interface ClaudeSessionInfo {
  sessionId: string;
  cwd?: string;
}

export type GetSessionInfo = (sessionId: string, options?: { dir?: string }) => Promise<ClaudeSessionInfo | undefined>;

export interface ResumeNotice {
  level: 'info' | 'warning';
  code: string;
  text: string;
}

export interface ResumePlan {
  /** `resume` the Claude session, or start a `fresh` one (with `history` as context when given). */
  mode: 'resume' | 'fresh';
  /** The Claude session id to resume or to preset. */
  providerSessionId: string;
  /** Saved turns to give the fresh session as context. */
  history?: readonly HistoryTurn[];
  notices: ResumeNotice[];
}

export const REPLAYED_NOTICE =
  'Claude Code did not know this session any more, so the saved conversation was given to a new Claude session as context.';

export function cwdChangedNotice(was: string, now: string): string {
  return `This session was started in ${was} and now runs in ${now}. Claude Code keeps its sessions per folder, so the saved conversation was given to a new Claude session as context.`;
}

/** Decides how to reopen the Claude session `id` in `cwd`. */
export async function planResume(
  id: string,
  cwd: string,
  history: readonly HistoryTurn[] | undefined,
  getInfo: GetSessionInfo | undefined,
  newId: () => string,
): Promise<ResumePlan> {
  const resume: ResumePlan = { mode: 'resume', providerSessionId: id, notices: [] };
  if (!getInfo) return resume;
  let here: ClaudeSessionInfo | undefined;
  let anywhere: ClaudeSessionInfo | undefined;
  try {
    here = await getInfo(id, { dir: cwd });
    if (!here) anywhere = await getInfo(id);
  } catch {
    // Can't tell: try to resume; an unknown id falls back to a replay then.
    return resume;
  }
  if (here) return resume;
  const saved = history?.length ? history : undefined;
  if (anywhere?.cwd && pathKey(anywhere.cwd) !== pathKey(cwd)) {
    return {
      mode: 'fresh',
      providerSessionId: newId(),
      ...(saved ? { history: saved } : {}),
      notices: [{ level: 'warning', code: 'cwdChanged', text: cwdChangedNotice(anywhere.cwd, cwd) }],
    };
  }
  // Same folder, spelled differently: let Claude find it.
  if (anywhere) return resume;
  if (!saved) return { mode: 'fresh', providerSessionId: id, notices: [] };
  return {
    mode: 'fresh',
    providerSessionId: newId(),
    history: saved,
    notices: [{ level: 'info', code: 'replayed', text: REPLAYED_NOTICE }],
  };
}

/** The CLI's answer to `resume` with an id it has no transcript for. */
export function isUnknownSession(text: string): boolean {
  return /no conversation found|session\b.*\bnot found|could not find (the )?session/i.test(text);
}
