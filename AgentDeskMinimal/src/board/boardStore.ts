// What the board adds to the sessions on disk: the phase of each card and a
// project name the user picked. One JSON file in the extension's global
// storage, so the sessions' own files are never written. No vscode.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type BoardCard, type BoardModel, isPhase, type Phase } from '../shared/protocol';
import { type DiskSession, projectOf } from '../sessions/types';

export interface BoardState {
  phases: Record<string, Phase>;
  projects: Record<string, string>;
}

export function cardKey(s: Pick<DiskSession, 'provider' | 'id'>): string {
  return `${s.provider}:${s.id}`;
}

export class BoardStore {
  private state: BoardState = { phases: {}, projects: {} };

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<BoardState>;
      const phases: Record<string, Phase> = {};
      for (const [k, v] of Object.entries(raw.phases ?? {})) if (isPhase(v)) phases[k] = v;
      const projects: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw.projects ?? {})) if (typeof v === 'string' && v) projects[k] = v;
      this.state = { phases, projects };
    } catch {
      this.state = { phases: {}, projects: {} };
    }
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await rename(tmp, this.file);
  }

  async setPhase(key: string, phase: Phase): Promise<void> {
    this.state.phases[key] = phase;
    await this.save();
  }

  async setProject(key: string, project: string): Promise<void> {
    const name = project.trim();
    if (name) this.state.projects[key] = name;
    else delete this.state.projects[key];
    await this.save();
  }

  model(sessions: DiskSession[]): BoardModel {
    const cards: BoardCard[] = sessions
      .map((s) => {
        const key = cardKey(s);
        return {
          key,
          provider: s.provider,
          title: s.title,
          project: this.state.projects[key] ?? projectOf(s.cwd),
          cwd: s.cwd,
          branch: s.branch,
          updated: s.updated,
          phase: this.state.phases[key] ?? 'Planning',
          client: s.client,
        };
      })
      .sort((a, b) => b.updated.localeCompare(a.updated));
    const projects = [...new Set(cards.map((c) => c.project))].sort((a, b) => a.localeCompare(b));
    return { cards, projects };
  }
}
