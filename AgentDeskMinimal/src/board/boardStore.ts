// What the board adds to the sessions on disk: the phase of each card, a
// project name the user picked for a session, and which projects are on the
// board at all (none until the user picks some). One JSON file in the
// extension's global storage, so the sessions' own files are never written.
// No vscode.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type BoardCard, type BoardModel, isPhase, type Phase } from '../shared/protocol';
import { type DiskSession, projectOf } from '../sessions/types';

export interface BoardState {
  phases: Record<string, Phase>;
  /** Per session: the project the user put it in. */
  projects: Record<string, string>;
  /** Projects shown on the board. */
  included: string[];
}

export interface ProjectSummary {
  name: string;
  sessions: number;
  /** ISO time of the newest session. */
  updated: string;
  included: boolean;
}

export function cardKey(s: Pick<DiskSession, 'provider' | 'id'>): string {
  return `${s.provider}:${s.id}`;
}

const sameName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;

export class BoardStore {
  private state: BoardState = { phases: {}, projects: {}, included: [] };

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<BoardState>;
      const phases: Record<string, Phase> = {};
      for (const [k, v] of Object.entries(raw.phases ?? {})) if (isPhase(v)) phases[k] = v;
      const projects: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.projects ?? {})) if (typeof v === 'string' && v) projects[k] = v;
      const included = Array.isArray(raw.included) ? raw.included.filter((p): p is string => typeof p === 'string') : [];
      this.state = { phases, projects, included };
    } catch {
      this.state = { phases: {}, projects: {}, included: [] };
    }
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await rename(tmp, this.file);
  }

  isIncluded(project: string): boolean {
    return this.state.included.some((p) => sameName(p, project));
  }

  async setPhase(key: string, phase: Phase): Promise<void> {
    this.state.phases[key] = phase;
    await this.save();
  }

  /** Puts a session in a project (empty = back to its folder's); that project joins the board. */
  async setProject(key: string, project: string): Promise<void> {
    const name = project.trim();
    if (name) {
      this.state.projects[key] = name;
      if (!this.isIncluded(name)) this.state.included.push(name);
    } else delete this.state.projects[key];
    await this.save();
  }

  async setIncluded(projects: string[]): Promise<void> {
    this.state.included = [...new Set(projects)];
    await this.save();
  }

  private projectOfSession(s: DiskSession): string {
    return this.state.projects[cardKey(s)] ?? projectOf(s.cwd);
  }

  /** Every project the sessions belong to, newest first, for the picker. */
  summaries(sessions: DiskSession[]): ProjectSummary[] {
    const by = new Map<string, ProjectSummary>();
    for (const s of sessions) {
      const name = this.projectOfSession(s);
      const p = by.get(name) ?? { name, sessions: 0, updated: '', included: this.isIncluded(name) };
      p.sessions++;
      if (s.updated > p.updated) p.updated = s.updated;
      by.set(name, p);
    }
    for (const name of this.state.included) {
      if (![...by.keys()].some((k) => sameName(k, name))) by.set(name, { name, sessions: 0, updated: '', included: true });
    }
    return [...by.values()].sort((a, b) => b.updated.localeCompare(a.updated) || a.name.localeCompare(b.name));
  }

  model(sessions: DiskSession[]): BoardModel {
    const cards: BoardCard[] = sessions
      .map((s) => {
        const key = cardKey(s);
        return {
          key,
          provider: s.provider,
          title: s.title,
          project: this.projectOfSession(s),
          cwd: s.cwd,
          branch: s.branch,
          updated: s.updated,
          phase: this.state.phases[key] ?? 'Planning',
          client: s.client,
        };
      })
      .filter((c) => this.isIncluded(c.project))
      .sort((a, b) => b.updated.localeCompare(a.updated));
    const projects = [...this.state.included].sort((a, b) => a.localeCompare(b));
    return { cards, projects };
  }
}
