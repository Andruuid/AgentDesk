// The Inbox root node. Sessions without a work item are added under it in S-19
// via ctx.tree.registerChildren(InboxNode.kind, ...).

import { vaultExists } from '../../core/vault/vaultReader';
import { ROOT_KIND } from '../tree/agentDeskTree';
import { InboxNode } from '../tree/nodes/inboxNode';
import type { Feature } from './index';

export const inboxFeature: Feature = {
  id: 'inbox',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(
        ROOT_KIND,
        async () => ((await vaultExists(ctx.vaultRoot())) ? [new InboxNode()] : []),
        10,
      ),
    );
  },
};
