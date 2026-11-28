// `agentdesk.json` at the vault root, vault format v1. No vscode import.
//
// v1 = { schemaVersion: 1, labels: [], phases: [...] }. The phases are a
// snapshot of the defaults taken on the first write; later edits (S-07+)
// change the file, not these constants.
//
// Readers tolerate a missing file, an older file (missing fields get the
// defaults) and unknown fields (kept, so a newer window's data survives a
// read-modify-write by an older one). Writes go through vaultWriter under
// the shared vault lock.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const VAULT_CONFIG_FILE = 'agentdesk.json';
export const VAULT_SCHEMA_VERSION = 1;

/** Named colors for projects, labels and phases. S-07 maps them to theme colors. */
export const PALETTE = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
export type PaletteColor = (typeof PALETTE)[number];

export const phaseSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    color: z.string().optional(),
    icon: z.string().optional(),
    /**
     * Other names this phase answers to (case-insensitive), so items written
     * with an older phase name land in the right column without a rewrite.
     * Only the default phases carry them.
     */
    aliases: z.array(z.string()).optional(),
  })
  .loose();
export type Phase = z.infer<typeof phaseSchema>;

export const labelSchema = z.object({ name: z.string().min(1), color: z.string().optional() }).loose();
export type Label = z.infer<typeof labelSchema>;

/**
 * Default phases: Planning → Implementing → Validating → Complete. The
 * aliases are the earlier defaults (New → Analysis → Implementation → Review →
 * Bugfix → Done), so existing `item.md` files keep their column.
 */
export const DEFAULT_PHASES: readonly Phase[] = [
  { id: 'planning', name: 'Planning', color: 'purple', icon: 'search', aliases: ['new', 'analysis'] },
  { id: 'implementing', name: 'Implementing', color: 'blue', icon: 'tools', aliases: ['implementation', 'bugfix'] },
  { id: 'validating', name: 'Validating', color: 'orange', icon: 'eye', aliases: ['review'] },
  { id: 'complete', name: 'Complete', color: 'green', icon: 'check', aliases: ['done'] },
];

export const vaultConfigSchema = z
  .object({
    schemaVersion: z.number().int().positive().default(VAULT_SCHEMA_VERSION),
    labels: z.array(labelSchema).default([]),
    phases: z
      .array(phaseSchema)
      .min(1)
      .default(() => DEFAULT_PHASES.map((p) => ({ ...p }))),
  })
  .loose();
export type VaultConfig = z.infer<typeof vaultConfigSchema>;

export function defaultVaultConfig(): VaultConfig {
  return vaultConfigSchema.parse({});
}

export type ParsedVaultConfig = { config: VaultConfig; warning?: undefined } | { config?: undefined; warning: string };

/** Parses the text of `agentdesk.json`. Pure. */
export function parseVaultConfig(text: string): ParsedVaultConfig {
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (err) {
    return { warning: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { warning: 'invalid agentdesk.json: not an object' };
  }
  const result = vaultConfigSchema.safeParse(data);
  if (!result.success) {
    return { warning: `invalid agentdesk.json: ${z.prettifyError(result.error).replace(/\s*\n\s*/g, '; ')}` };
  }
  return { config: result.data };
}

export interface VaultConfigRead {
  /** Parsed config; defaults when the file is missing. Undefined when the file is invalid. */
  readonly config: VaultConfig | undefined;
  /** False when `agentdesk.json` does not exist yet. */
  readonly exists: boolean;
  readonly warning: string | undefined;
}

/** Reads `<root>/agentdesk.json`. Never creates it. */
export async function readVaultConfig(root: string): Promise<VaultConfigRead> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, VAULT_CONFIG_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: defaultVaultConfig(), exists: false, warning: undefined };
    }
    throw err;
  }
  const parsed = parseVaultConfig(text);
  return { config: parsed.config, exists: true, warning: parsed.warning };
}

export function serializeVaultConfig(config: VaultConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}
