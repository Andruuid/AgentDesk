// Chat header (S-20): project (emoji icon, palette colors for the stripe),
// item key/title and phase, from the catalog (front-matter only). The
// module re-posts the header when the catalog changes it (rename, phase
// change, project color, a move to another item). No vscode import.

import { PALETTE_DEFAULTS, paletteColor, projectIcon } from '../../core/model/projectColors';
import type { CatalogDisposable, CatalogReader } from '../../core/vault/catalog';
import { parseItemId } from '../../core/vault/itemRepo';
import type { ChatHeaderInfo, HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule } from './chatController';

/** Header of a session in `workItem` (`<slug>/<folder>`); `{}` for the Inbox. */
export function headerInfo(catalog: CatalogReader, workItem: string | undefined): ChatHeaderInfo {
  if (!workItem) return {};
  const item = catalog.item(workItem);
  const slug = item?.projectSlug ?? parseItemId(workItem)?.projectSlug;
  const project = slug ? catalog.project(slug) : undefined;
  const out: ChatHeaderInfo = {};
  if (project || slug) {
    const color = paletteColor(project?.project?.color);
    const emoji = projectIcon(project?.project?.icon).prefix;
    out.project = {
      name: project?.name ?? slug!,
      ...(emoji ? { emoji } : {}),
      ...(color ? { colors: { ...PALETTE_DEFAULTS[color] } } : {}),
    };
  }
  out.item = item
    ? { ...(item.key ? { key: item.key } : {}), title: item.title }
    : { title: parseItemId(workItem)?.folder ?? workItem };
  if (item?.phase) out.phase = item.phase;
  return out;
}

export class ChatHeaderModule implements ChatModule {
  private last = '';
  private readonly listener: CatalogDisposable;

  constructor(
    private readonly catalog: CatalogReader,
    /** Read on each update: Move to Work Item changes it. */
    private readonly workItem: () => string | undefined,
    private readonly view: { post(msg: HostToWebview): void },
  ) {
    this.listener = catalog.onDidChange(() => this.update(false));
  }

  onReady(): void {
    this.update(true);
  }

  private update(force: boolean): void {
    const header = headerInfo(this.catalog, this.workItem());
    const json = JSON.stringify(header);
    if (!force && json === this.last) return;
    this.last = json;
    this.view.post({ type: 'header', header });
  }

  dispose(): void {
    this.listener.dispose();
  }
}
