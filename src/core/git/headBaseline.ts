// `git HEAD` baselines for files touched (S-36, also for S-38): when a
// provider reports a write only after it happened (the Copilot SDK's
// `tool.execution_complete.fileEdits` without a permission request carrying
// the before-content), the pre-session content is unknown, so the diff
// compares against the file in `git HEAD`, labelled as such (snapshot source
// `git`). No vscode import.
//
// - The repo is found from the file's folder (`git rev-parse --show-prefix`
//   there; non-zero = not in a work tree → undefined, no baseline). Running
//   git in the folder and naming the file `HEAD:./<name>` avoids comparing
//   absolute paths (Windows case, 8.3 short names, symlinked temp folders).
//   `git cat-file --filters` gives the text as checked out (autocrlf), so
//   a CRLF work tree doesn't diff on every line. The path is first
//   resolved to its on-disk case (`realpath.native`): git paths are
//   case-sensitive, Windows paths are not.
// - In HEAD → its text; not in HEAD (new or untracked file, or a repo
//   without commits) → NEW_FILE, so the diff is against empty.

import { realpath } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { NEW_FILE, type BaselineInput } from '../session/snapshotStore';
import type { GitExec } from './gitExec';

/** The `git HEAD` baseline of `file` (absolute); undefined when it is not in a git work tree (or git is missing). */
export async function headBaselineOf(file: string, git: GitExec): Promise<BaselineInput | undefined> {
  try {
    const real = await trueCase(file);
    const dir = path.dirname(real);
    const inside = await git(['rev-parse', '--show-prefix'], dir);
    if (inside.code !== 0) return undefined;
    // `--filters`: as checked out (line endings), so only real changes show in the diff.
    const r = await git(['cat-file', '--filters', `HEAD:./${path.basename(real)}`], dir);
    return r.code === 0 ? { text: r.stdout } : NEW_FILE;
  } catch {
    return undefined;
  }
}

const realpathNative = promisify(realpath.native);

/** The path as stored on disk (git paths are case-sensitive, Windows paths are not); a deleted file keeps its name. */
async function trueCase(file: string): Promise<string> {
  try {
    return await realpathNative(file);
  } catch {
    try {
      return path.join(await realpathNative(path.dirname(file)), path.basename(file));
    } catch {
      return file;
    }
  }
}
