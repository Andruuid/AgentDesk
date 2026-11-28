// Vault-copy notice (S-24): a file that changed during the turn holds vault
// content. Red, with Delete File (moves it to the trash) and Keep; once
// answered it shows the outcome.

import { memo, useContext, useState } from 'react';
import type { VaultCopyView } from '../../../src/shared/protocol/chat';
import { PostContext } from './CodeBlock';

const STATE_TEXT: Record<Exclude<VaultCopyView['state'], 'pending'>, string> = {
  deleted: 'Moved to the trash.',
  kept: 'Kept.',
  deleteFailed: 'The file could not be deleted.',
};

export const VaultCopyNotice = memo(function VaultCopyNotice({
  notice: n,
  readOnly = false,
}: {
  notice: VaultCopyView;
  readOnly?: boolean;
}) {
  const post = useContext(PostContext);
  const [sent, setSent] = useState(false);
  const act = (action: 'delete' | 'keep'): void => {
    if (sent) return;
    setSent(true);
    post({ type: 'vaultCopyAction', id: n.id, action });
  };
  return (
    <div className="vault-copy" role="alert">
      <div className="vault-copy-title">vault content copied to {n.path}</div>
      <div className="vault-copy-reason">{n.reason}</div>
      {n.state === 'pending' && !readOnly ? (
        <div className="permission-actions">
          <button type="button" disabled={sent} onClick={() => act('delete')}>
            Delete File
          </button>
          <button type="button" className="secondary" disabled={sent} onClick={() => act('keep')}>
            Keep
          </button>
        </div>
      ) : (
        n.state !== 'pending' && <div className="vault-copy-state">{STATE_TEXT[n.state]}</div>
      )}
    </div>
  );
});
