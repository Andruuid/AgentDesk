// Sidebar webview protocol: the typed crossing between the extension
// (src/ui/webviews/sidebarView.ts) and the sidebar webview
// (webview-ui/src/sidebar). It replaces the native AgentDesk tree view.
// No vscode import. Both sides validate what they receive.
//
// The host pushes a whole SidebarModel (built from catalog front-matter and
// the live status bus by core/sidebar/sidebarModel.ts) whenever the old tree
// would have refreshed. The webview renders it and posts `run` for context
// menu entries and clicks; the host rebuilds the matching tree node
// (ProjectNode, ItemNode, SessionNode …) so the existing commands keep
// working unchanged. Only commands listed in SIDEBAR_MENUS (plus the click
// commands) are accepted.

import { z } from 'zod';

const id = z.string().min(1).max(2000);
const hex = z.string().regex(/^#[0-9a-fA-F]{3,8}$/);
/** A codicon id (`package`, `circle-large-outline`), rendered with the bundled codicon font. */
const codicon = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

// ---- model -------------------------------------------------------------------

/** Palette colors per VS Code theme kind (the webview picks by body class). */
export const sidebarColorsSchema = z.strictObject({
  light: hex,
  dark: hex,
  highContrast: hex,
  highContrastLight: hex,
});
export type SidebarColors = z.infer<typeof sidebarColorsSchema>;

export const sessionStateSchema = z.enum(['idle', 'running', 'needs-input', 'error', 'done']);
export type SidebarSessionState = z.infer<typeof sessionStateSchema>;

/** Menu context of a row; mirrors the old tree's `contextValue`. */
export const sidebarContextSchema = z.enum([
  'project',
  'project.invalid',
  'item',
  'item.invalid',
  'session',
  'session.live',
  'session.invalid',
  'inbox',
  'archive.project',
  'archive.item',
  'archive.session',
  'archive.group',
]);
export type SidebarContext = z.infer<typeof sidebarContextSchema>;

export const sidebarSessionSchema = z.strictObject({
  /** Session file (the command target). */
  file: id,
  sessionId: z.string(),
  title: z.string(),
  state: sessionStateSchema,
  /** Another window's folder when the session is live there. */
  owner: z.string().optional(),
  /** S-42 stub of a session in VS Code's Claude agent: click shows it instead of a chat. */
  external: z.boolean(),
  /** Last activity (front-matter `updated`, else `created`), epoch ms; live sessions: now. */
  time: z.number(),
  /** Work item label, for archived sessions shown under a project group. */
  itemLabel: z.string().optional(),
  tooltip: z.string(),
  context: sidebarContextSchema,
});
export type SidebarSession = z.infer<typeof sidebarSessionSchema>;

export const sidebarItemSchema = z.strictObject({
  id,
  /** `KEY Title`. */
  label: z.string(),
  phase: z.string().optional(),
  /** Codicon of the phase (as in the old tree); absent = default (warning when the phase is unknown). */
  icon: codicon.optional(),
  /** The phase is missing or not configured. */
  phaseUnknown: z.boolean(),
  /** Needs-input wins over running. */
  live: z.enum(['running', 'needs-input']).optional(),
  /** Most recent activity of the item's sessions (or the item itself), epoch ms. */
  time: z.number(),
  tooltip: z.string(),
  context: sidebarContextSchema,
  sessions: z.array(sidebarSessionSchema),
});
export type SidebarItem = z.infer<typeof sidebarItemSchema>;

export const sidebarProjectSchema = z.strictObject({
  slug: id,
  name: z.string(),
  /** Emoji icon (shown instead of the codicon). */
  emoji: z.string().optional(),
  /** Project codicon (`icon` in project.md, else `project`), tinted in the project color. */
  icon: codicon.optional(),
  colors: sidebarColorsSchema.optional(),
  /** Sessions running or waiting for input. */
  liveCount: z.number().int().nonnegative(),
  needsInput: z.number().int().nonnegative(),
  /** Non-archived sessions. */
  sessionCount: z.number().int().nonnegative(),
  tooltip: z.string(),
  context: sidebarContextSchema,
  items: z.array(sidebarItemSchema),
});
export type SidebarProject = z.infer<typeof sidebarProjectSchema>;

export const sidebarLiveSchema = z.strictObject({
  sessionId: id,
  title: z.string(),
  status: z.enum(['running', 'needs-input']),
  owner: z.string().optional(),
  where: z.string().optional(),
  colors: sidebarColorsSchema.optional(),
});
export type SidebarLive = z.infer<typeof sidebarLiveSchema>;

export const sidebarArchivedItemSchema = z.strictObject({
  id,
  label: z.string(),
  tooltip: z.string(),
  sessions: z.array(sidebarSessionSchema),
});
export type SidebarArchivedItem = z.infer<typeof sidebarArchivedItemSchema>;

export const sidebarArchiveGroupSchema = z.strictObject({
  /** `inbox` or the project slug. */
  key: id,
  label: z.string(),
  /** Project slug; absent for the Inbox group. */
  slug: z.string().optional(),
  emoji: z.string().optional(),
  icon: codicon.optional(),
  colors: sidebarColorsSchema.optional(),
  /** The project itself is archived (Restore on the group). */
  restorable: z.boolean(),
  note: z.string().optional(),
  items: z.array(sidebarArchivedItemSchema),
  sessions: z.array(sidebarSessionSchema),
});
export type SidebarArchiveGroup = z.infer<typeof sidebarArchiveGroupSchema>;

export const sidebarNoticeSchema = z.strictObject({
  text: z.string(),
  level: z.enum(['info', 'warning', 'error']),
  tooltip: z.string().optional(),
});
export type SidebarNotice = z.infer<typeof sidebarNoticeSchema>;

export const sidebarModelSchema = z.strictObject({
  notices: z.array(sidebarNoticeSchema),
  /** S-34 filter query, when the sidebar is filtered. */
  filter: z.string().optional(),
  /** True when a filter is set and nothing matched. */
  filterEmpty: z.boolean(),
  live: z.array(sidebarLiveSchema),
  projects: z.array(sidebarProjectSchema),
  /** Sessions without a work item (old Inbox), newest first. */
  unfiled: z.array(sidebarSessionSchema),
  /** Whether anything is archived (the Archive section shows). */
  hasArchive: z.boolean(),
  /** Archived groups; only filled while the webview has the Archive open (lazy). */
  archive: z.array(sidebarArchiveGroupSchema).optional(),
});
export type SidebarModel = z.infer<typeof sidebarModelSchema>;

// ---- menus -------------------------------------------------------------------

export interface SidebarMenuEntry {
  readonly command: string;
  readonly title: string;
  /** Separator groups, as in package.json `view/item/context`. */
  readonly group: string;
}

const m = (command: string, title: string, group: string): SidebarMenuEntry => ({
  command: `agentdesk.${command}`,
  title,
  group,
});

/** The old tree's context menus (package.json `view/item/context`), per row context. */
export const SIDEBAR_MENUS: Readonly<Record<SidebarContext, readonly SidebarMenuEntry[]>> = {
  project: [
    m('newItem', 'New Work Item', '1_create'),
    m('newItemFromTicket', 'New Work Item from Ticket Text', '1_create'),
    m('editProject', 'Edit Project', '2_edit'),
    m('archive', 'Archive', '8_archive'),
    m('openVaultFolder', 'Open Vault Folder', '9_vault'),
  ],
  'project.invalid': [m('archive', 'Archive', '8_archive'), m('openVaultFolder', 'Open Vault Folder', '9_vault')],
  item: [
    m('setActiveItem', 'Set Active Work Item', '0_active'),
    m('openItem', 'Open Work Item', '1_open'),
    m('continueItem', 'Continue', '1_open'),
    m('openInClaudeAgent', 'Open in VS Code Claude Agent', '1_open'),
    m('newSession', 'New Session', '1_create'),
    m('newSessionWith', 'New Session with…', '1_create'),
    m('renameItem', 'Rename', '2_edit'),
    m('changePhase', 'Change Phase', '2_edit'),
    m('editItemLabels', 'Labels…', '2_edit'),
    m('addContextFiles', 'Add Context Files…', '3_context'),
    m('archive', 'Archive', '8_archive'),
    m('openVaultFolder', 'Open Vault Folder', '9_vault'),
  ],
  'item.invalid': [m('archive', 'Archive', '8_archive'), m('openVaultFolder', 'Open Vault Folder', '9_vault')],
  session: [
    m('openSession', 'Open Session', '1_open'),
    m('renameSession', 'Rename Session', '2_edit'),
    m('moveSession', 'Move to Work Item…', '2_edit'),
    m('markSessionDone', 'Mark as Done', '2_edit'),
    m('revealFilesTouched', 'Reveal Files Touched', '3_context'),
    m('wrapUp', 'Wrap Up', '3_context'),
    m('archive', 'Archive', '8_archive'),
  ],
  'session.live': [
    m('openSession', 'Open Session', '1_open'),
    m('revealFilesTouched', 'Reveal Files Touched', '3_context'),
    m('wrapUp', 'Wrap Up', '3_context'),
  ],
  'session.invalid': [m('openSession', 'Open Session', '1_open'), m('archive', 'Archive', '8_archive')],
  inbox: [m('newSession', 'New Session', '1_create'), m('newSessionWith', 'New Session with…', '1_create')],
  'archive.project': [m('restore', 'Restore', '8_archive')],
  'archive.item': [m('restore', 'Restore', '8_archive')],
  'archive.session': [m('openSession', 'Open Session', '1_open'), m('restore', 'Restore', '8_archive')],
  'archive.group': [],
};

/** Commands a row click runs (not in the menus above). */
export const OPEN_SESSION = 'agentdesk.openSession';
export const OPEN_EXTERNAL_SESSION = 'agentdesk.openExternalSession';
export const OPEN_TODAY_SESSION = 'agentdesk.today.openSession';

// ---- webview → extension ----------------------------------------------------

export const sidebarTargetSchema = z.strictObject({
  kind: z.enum(['project', 'item', 'session', 'inbox', 'archivedProject', 'archivedItem', 'archivedSession']),
  /** Project slug, item id or session file; empty for the inbox. */
  id: z.string().max(2000),
});
export type SidebarTarget = z.infer<typeof sidebarTargetSchema>;

export const sidebarWebviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  /** A menu entry or a click: run `command` with the node rebuilt from `target`. */
  z.strictObject({ type: z.literal('run'), command: z.string().max(200), target: sidebarTargetSchema }),
  /** A click on a live session in the top strip (by id: it may not be saved yet). */
  z.strictObject({ type: z.literal('openLive'), sessionId: id }),
  /** The Archive section opened or closed: the host fills `archive` only while open. */
  z.strictObject({ type: z.literal('archiveOpen'), open: z.boolean() }),
  /** A target-less action shown in the view ("New Project" in the empty state, "Clear filter"). */
  z.strictObject({ type: z.literal('global'), command: z.enum(['agentdesk.newProject', 'agentdesk.clearTreeFilter']) }),
]);
export type SidebarWebviewToHost = z.infer<typeof sidebarWebviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

export const sidebarHostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('model'), model: sidebarModelSchema, now: z.number() }),
]);
export type SidebarHostToWebview = z.infer<typeof sidebarHostToWebviewSchema>;

// ---- guards ------------------------------------------------------------------

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function guard<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, message: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

export const parseSidebarWebviewMessage = (raw: unknown): ParseResult<SidebarWebviewToHost> =>
  guard(sidebarWebviewToHostSchema, raw);

export const parseSidebarHostMessage = (raw: unknown): ParseResult<SidebarHostToWebview> =>
  guard(sidebarHostToWebviewSchema, raw);

/** Is `command` allowed on a target of `kind`? (Menus plus the click commands.) */
export function sidebarCommandAllowed(command: string, kind: SidebarTarget['kind']): boolean {
  if (kind === 'session' && command === OPEN_EXTERNAL_SESSION) return true;
  if (kind === 'archivedSession' && command === OPEN_SESSION) return true;
  const contexts: Record<SidebarTarget['kind'], readonly SidebarContext[]> = {
    project: ['project', 'project.invalid'],
    item: ['item', 'item.invalid'],
    session: ['session', 'session.live', 'session.invalid'],
    inbox: ['inbox'],
    archivedProject: ['archive.project'],
    archivedItem: ['archive.item'],
    archivedSession: ['archive.session'],
  };
  return contexts[kind].some((c) => SIDEBAR_MENUS[c].some((e) => e.command === command));
}
