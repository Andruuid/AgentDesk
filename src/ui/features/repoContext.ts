// Repo-local context folder (S-27, build prompt section 8).
//
// "Create Repo-Local Context Folder" (`agentdesk.createRepoLocalContext`) is
// only offered when `agentdesk.allowRepoLocalContext` is on (manifest
// `when` clause; the handler checks again). It creates `.agentdesk-context/`
// in a repo root and lists it in the repo's local `info/exclude` through
// core/git/localExclude — never in `.gitignore`. Candidate repos: the active
// item's project repos, then the workspace folders; only git work trees,
// deduplicated by top-level folder. Several → QuickPick.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { runGit } from '../../core/git/gitExec';
import { createRepoLocalContext, repoTopLevel } from '../../core/git/localExclude';
import type { Feature, FeatureContext } from './index';

export const CREATE_REPO_CONTEXT_COMMAND = 'agentdesk.createRepoLocalContext';
export const ALLOW_REPO_CONTEXT_SETTING = 'allowRepoLocalContext';

export const repoContextFeature: Feature = {
  id: 'repoContext',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(CREATE_REPO_CONTEXT_COMMAND, () => createCommand(ctx)),
    );
  },
};

async function createCommand(ctx: FeatureContext): Promise<void> {
  if (!vscode.workspace.getConfiguration('agentdesk').get<boolean>(ALLOW_REPO_CONTEXT_SETTING, false)) {
    void vscode.window.showInformationMessage(
      'Repo-local context folders are off. Turn on "agentdesk.allowRepoLocalContext" to use them.',
    );
    return;
  }
  const repo = await pickRepo(ctx);
  if (!repo) return;
  try {
    const result = await createRepoLocalContext(runGit, repo);
    ctx.log.info(
      `Repo-local context folder ${result.folder}; ${result.added ? 'added to' : 'already in'} ${result.excludeFile}`,
    );
    void vscode.window.showInformationMessage(
      `Created ${path.basename(result.folder)} in ${path.basename(result.topLevel)} (excluded locally via info/exclude).`,
    );
  } catch (err) {
    ctx.log.error(`Could not create the repo-local context folder in ${repo}`, err);
    void vscode.window.showErrorMessage(
      `Could not create the repo-local context folder: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Git top-level folders to offer, active item's project repos first. */
async function candidateRepos(ctx: FeatureContext): Promise<string[]> {
  const dirs: string[] = [];
  const item = ctx.activeItem.get();
  const project = item ? ctx.catalog.project(item.projectSlug) : undefined;
  dirs.push(...(project?.project?.repos ?? []));
  dirs.push(
    ...(vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
  );

  const tops = await Promise.all(dirs.map((d) => repoTopLevel(runGit, d)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const top of tops) {
    if (!top) continue;
    const key = process.platform === 'win32' ? top.toLowerCase() : top;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(top);
  }
  return out;
}

async function pickRepo(ctx: FeatureContext): Promise<string | undefined> {
  const repos = await candidateRepos(ctx);
  if (repos.length === 0) {
    void vscode.window.showWarningMessage(
      "No git repository found in the active item's project or the open workspace folders.",
    );
    return undefined;
  }
  if (repos.length === 1) return repos[0];
  const picked = await vscode.window.showQuickPick(
    repos.map((r) => ({ label: path.basename(r), description: r, repo: r })),
    { placeHolder: 'Repository for the repo-local context folder' },
  );
  return picked?.repo;
}
