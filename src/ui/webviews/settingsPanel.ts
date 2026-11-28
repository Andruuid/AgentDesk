// AgentDesk settings page: a webview panel with real controls over the
// `agentdesk.*` settings (one instance per window; features/settings.ts
// reveals it if open). Every inbound message goes through the zod guard.
//
// - Every write goes to the *user* settings (ConfigurationTarget.Global),
//   never to a workspace or folder (no .vscode/settings.json). A value equal
//   to the default is removed instead of written. Keys a workspace overrides
//   are flagged on the page (`overridden`).
// - The page is re-pushed on every `agentdesk.*` configuration change, so
//   edits elsewhere (settings.json, another window) show up live.
// - Provider status: Copilot asks the registry's implementations in order
//   (SDK, then vscode.lm) via isAvailable/unavailableReason; Claude Code runs
//   a fresh checkClaudeCli (the provider's own check is cached). No session
//   is started. Model lists come from the provider's `listModels` (Claude
//   Code: read from the CLI, with a `claude update` hint for an older one).

import * as vscode from 'vscode';
import { resolveWorktreeRoot } from '../../core/git/worktreeOps';
import { resolvePhases } from '../../core/model/phases';
import { readAgentSettings, SETTING_KEYS } from '../../core/settings/agentSettings';
import { resolveVaultPath } from '../../core/vault/vaultReader';
import { checkClaudeCli, type ClaudeCliStatus } from '../../providers/claude/availability';
import { CLAUDE_FALLBACK_MODELS } from '../../providers/claude/claudeModels';
import type { ProviderRegistry } from '../../providers/registry';
import type { AgentProvider, ModelInfo } from '../../providers/types';
import {
  parseSettingsWebviewMessage,
  type ProviderStatus,
  type SettingsHostToWebview,
  type SettingsProviderId,
  type SettingsView,
  type SettingsWebviewToHost,
} from '../../shared/protocol/settings';
import { buildWebviewHtml } from './webviewHtml';

export const SETTINGS_VIEW_TYPE = 'agentdesk.settings';
const WEBVIEW_DIR = ['dist', 'webview'];
const SECTION = 'agentdesk';
const DEFAULT_AUTO_ARCHIVE_DAYS = 14;
/** Keys the page shows; checked for workspace overrides. */
const PAGE_KEYS = [
  SETTING_KEYS.defaultProvider,
  SETTING_KEYS.defaultModels,
  SETTING_KEYS.favoriteModels,
  SETTING_KEYS.defaultReasoningEffort,
  SETTING_KEYS.defaultMode,
  'vaultPath',
  'worktreeRoot',
  'notifications',
  'autoArchiveDays',
  'allowRepoLocalContext',
  'phases',
] as const;
const BILLING: Record<SettingsProviderId, string> = {
  copilot: 'Billed: Copilot plan',
  'claude-code': 'Billed: Anthropic',
};

export interface SettingsPanelOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  /** The chat's provider registry; undefined if the chat feature did not activate. */
  registry(): ProviderRegistry | undefined;
  /** Claude CLI check (tests may replace it). */
  checkClaude?: () => Promise<ClaudeCliStatus>;
}

export class SettingsPanel implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly seq: Record<SettingsProviderId, number> = { copilot: 0, 'claude-code': 0 };
  private ready = false;
  private disposed = false;

  static create(o: SettingsPanelOptions): SettingsPanel {
    const root = vscode.Uri.joinPath(o.extension.extensionUri, ...WEBVIEW_DIR);
    const panel = vscode.window.createWebviewPanel(SETTINGS_VIEW_TYPE, 'AgentDesk Settings', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [root],
      retainContextWhenHidden: false,
    });
    panel.iconPath = new vscode.ThemeIcon('gear');
    const webview = panel.webview;
    webview.html = buildWebviewHtml({
      cspSource: webview.cspSource,
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'settings.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'settings.css')).toString(),
      title: 'AgentDesk Settings',
    });
    return new SettingsPanel(panel, o);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly o: SettingsPanelOptions,
  ) {
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      panel.onDidDispose(() => this.dispose()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SECTION)) this.pushSettings();
      }),
    );
  }

  get onDidDispose(): vscode.Event<void> {
    return this.panel.onDidDispose;
  }

  reveal(): void {
    this.panel.reveal();
  }

  private receive(raw: unknown): void {
    const parsed = parseSettingsWebviewMessage(raw);
    if (!parsed.ok) {
      this.o.log.warn(`Settings webview sent a malformed message, ignored: ${parsed.error}`);
      return;
    }
    void this.handle(parsed.message);
  }

  private async handle(msg: SettingsWebviewToHost): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.pushSettings();
        void this.check('copilot');
        void this.check('claude-code');
        return;
      case 'recheck':
        return this.check(msg.provider);
      case 'setDefaultProvider':
        return this.write(SETTING_KEYS.defaultProvider, msg.provider === 'copilot' ? undefined : msg.provider);
      case 'setDefaultModel': {
        const next: Record<string, string> = { ...this.agentSettings().defaultModels };
        if (msg.model) next[msg.provider] = msg.model;
        else delete next[msg.provider];
        return this.write(SETTING_KEYS.defaultModels, Object.keys(next).length ? next : undefined);
      }
      case 'setFavorites': {
        const favorites = [...new Set(msg.favorites.map((f) => f.trim()))];
        return this.write(SETTING_KEYS.favoriteModels, favorites.length ? favorites : undefined);
      }
      case 'setEffort':
        return this.write(SETTING_KEYS.defaultReasoningEffort, msg.effort === 'default' ? undefined : msg.effort);
      case 'setDefaultMode':
        return this.write(SETTING_KEYS.defaultMode, msg.mode === 'default' ? undefined : msg.mode);
      case 'setPath':
        return this.write(msg.key, msg.value.trim() || undefined);
      case 'browse': {
        const view = this.view();
        const current = msg.key === 'vaultPath' ? view.vaultPathEffective : view.worktreeRootEffective;
        const picked = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          defaultUri: vscode.Uri.file(current),
          openLabel: 'Select Folder',
          title: msg.key === 'vaultPath' ? 'AgentDesk vault folder' : 'AgentDesk worktree folder',
        });
        const folder = picked?.[0];
        if (folder) await this.write(msg.key, folder.fsPath);
        return;
      }
      case 'setToggle':
        return this.write(msg.key, msg.value);
      case 'setAutoArchiveDays':
        return this.write('autoArchiveDays', msg.days === DEFAULT_AUTO_ARCHIVE_DAYS ? undefined : msg.days);
      case 'openSettingsJson':
        await vscode.commands.executeCommand('workbench.action.openSettingsJson');
        return;
    }
  }

  /** User settings only (ConfigurationTarget.Global); `undefined` removes the key. */
  private async write(key: string, value: unknown): Promise<void> {
    try {
      await vscode.workspace.getConfiguration(SECTION).update(key, value, vscode.ConfigurationTarget.Global);
    } catch (err) {
      const message = `Could not save agentdesk.${key}: ${err instanceof Error ? err.message : String(err)}`;
      this.o.log.error(`Settings: ${message}`, err);
      this.post({ type: 'error', message });
    }
  }

  private agentSettings(): ReturnType<typeof readAgentSettings> {
    const cfg = vscode.workspace.getConfiguration(SECTION);
    return readAgentSettings((k) => cfg.get(k));
  }

  private view(): SettingsView {
    const cfg = vscode.workspace.getConfiguration(SECTION);
    const a = readAgentSettings((k) => cfg.get(k));
    const vaultPath = stringOr(cfg.get('vaultPath'));
    const worktreeRoot = stringOr(cfg.get('worktreeRoot'));
    const days = cfg.get('autoArchiveDays');
    const phases = resolvePhases(cfg.get('phases'));
    const overridden = PAGE_KEYS.filter((k) => {
      const i = cfg.inspect(k);
      return i?.workspaceValue !== undefined || i?.workspaceFolderValue !== undefined;
    });
    return {
      defaultProvider: a.defaultProvider,
      defaultModels: { ...a.defaultModels },
      favorites: a.favoriteModels.map((f) => `${f.provider}:${f.model}`),
      effort: a.defaultReasoningEffort,
      mode: a.defaultMode,
      vaultPath,
      vaultPathEffective: resolveVaultPath(vaultPath),
      worktreeRoot,
      worktreeRootEffective: resolveWorktreeRoot(worktreeRoot),
      notifications: cfg.get('notifications') !== false,
      autoArchiveDays:
        typeof days === 'number' && Number.isFinite(days) && days >= 0 ? Math.floor(days) : DEFAULT_AUTO_ARCHIVE_DAYS,
      allowRepoLocalContext: cfg.get('allowRepoLocalContext') === true,
      phases: phases.phases.map((p) => ({
        name: p.name,
        ...(p.color ? { color: p.color } : {}),
        ...(p.icon ? { icon: p.icon } : {}),
      })),
      ...(phases.warning ? { phasesWarning: phases.warning } : {}),
      overridden: [...overridden],
    };
  }

  private pushSettings(): void {
    if (!this.ready || this.disposed) return;
    try {
      this.post({ type: 'settings', settings: this.view() });
    } catch (err) {
      this.o.log.error('Settings: building the page failed', err);
    }
  }

  /** Status, then models, of one provider. A newer check drops an older one's results. */
  private async check(provider: SettingsProviderId): Promise<void> {
    const mine = ++this.seq[provider];
    const current = (): boolean => mine === this.seq[provider] && !this.disposed;
    const billing = BILLING[provider];
    this.post({
      type: 'providerStatus',
      status: { provider, state: 'checking', summary: 'Checking…', billing },
    });
    const registry = this.o.registry();
    let status: ProviderStatus;
    let lister: AgentProvider | undefined;
    if (!registry) {
      status = {
        provider,
        state: 'unavailable',
        summary: 'Not loaded',
        detail: 'The chat providers did not load; see the AgentDesk output channel.',
        billing,
      };
    } else if (provider === 'copilot') {
      ({ status, lister } = await copilotStatus(
        registry.all().filter((p) => p.id === 'copilot'),
        billing,
      ));
    } else {
      const cli = await (this.o.checkClaude ?? checkClaudeCli)().catch((err: unknown): ClaudeCliStatus => ({
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      }));
      status = cli.ok
        ? {
            provider,
            state: 'ok',
            summary: `Claude Code CLI ${cli.version}, signed in`,
            detail: `${cli.executable}${cli.authMethod ? ` (${cli.authMethod})` : ''}`,
            billing,
          }
        : { provider, state: 'unavailable', summary: 'Not available', detail: cli.reason, billing };
      lister = registry.get('claude-code');
    }
    if (!current()) return;
    this.post({ type: 'providerStatus', status });

    let models: ModelInfo[] = [];
    let error: string | undefined;
    try {
      models = lister?.listModels ? await lister.listModels() : provider === 'claude-code' ? [...CLAUDE_FALLBACK_MODELS] : [];
    } catch (err) {
      error = `Listing the models failed: ${err instanceof Error ? err.message : String(err)}`;
      this.o.log.warn(`Settings: ${provider} ${error}`);
    }
    if (!current()) return;
    // Claude Code: an older CLI maps its aliases to older models (claudeModels.ts).
    const note = status.state === 'ok' ? lister?.modelsNote?.() : undefined;
    if (note) this.post({ type: 'providerStatus', status: { ...status, detail: [status.detail, note].filter(Boolean).join(' ') } });
    this.post({
      type: 'models',
      provider,
      models: models.map((m) => ({ id: m.id, label: m.label || m.id })),
      ...(error ? { error } : {}),
    });
  }

  private post(msg: SettingsHostToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposables.splice(0)) d.dispose();
    this.panel.dispose();
  }
}

/** Copilot: the first available implementation (SDK, then VS Code LM), with the reasons for the skipped ones. */
async function copilotStatus(
  chain: readonly AgentProvider[],
  billing: string,
): Promise<{ status: ProviderStatus; lister?: AgentProvider }> {
  const reasons: string[] = [];
  for (const [i, p] of chain.entries()) {
    const ok = await p.isAvailable().catch(() => false);
    if (ok) {
      const summary = i === 0 ? `${p.label}: signed in` : `Falling back to ${p.label}`;
      return {
        status: {
          provider: 'copilot',
          state: i === 0 ? 'ok' : 'fallback',
          summary,
          ...(reasons.length ? { detail: reasons.join(' ') } : {}),
          billing,
        },
        lister: p,
      };
    }
    reasons.push(p.unavailableReason?.() ?? `${p.label} is not available.`);
  }
  return {
    status: {
      provider: 'copilot',
      state: 'unavailable',
      summary: 'Not available',
      detail: reasons.join(' ') || 'No Copilot provider is registered.',
      billing,
    },
  };
}

function stringOr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
