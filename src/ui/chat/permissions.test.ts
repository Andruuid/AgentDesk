import { describe, expect, it, vi } from 'vitest';
import type { HostToWebview } from '../../shared/protocol/chat';
import { PermissionsModule } from './permissions';

const ask = {
  type: 'permission' as const,
  requestId: 'p1',
  kind: 'edit' as const,
  title: 'Edit a.ts',
  canAlwaysAllow: true,
};

describe('PermissionsModule', () => {
  it('forwards answers for pending requests only and re-posts them on webview reload', () => {
    const respond = vi.fn();
    const posts: HostToWebview[] = [];
    const m = new PermissionsModule({ respond }, { post: (msg) => posts.push(msg) });
    m.onWebviewMessage({ type: 'permission', requestId: 'p1', decision: 'allow' });
    expect(respond).not.toHaveBeenCalled();

    m.onEvent(ask);
    m.onReady();
    expect(posts).toEqual([{ type: 'stream', events: [ask] }]);
    m.onWebviewMessage({ type: 'permission', requestId: 'p1', decision: 'allowAlways' });
    expect(respond).toHaveBeenCalledWith('p1', 'allowAlways');

    m.onEvent({ type: 'permissionResolved', requestId: 'p1', decision: 'allowAlways', by: 'user' });
    expect(m.pendingIds).toEqual([]);
    m.onReady();
    expect(posts).toHaveLength(1);
  });
});
