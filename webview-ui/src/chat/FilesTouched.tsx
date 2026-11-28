// Files-touched strip (S-23): one chip per file the session's agent edited,
// between the messages and the input. A click asks the host to open the
// diff against the pre-edit snapshot (or the plain file without one).

import { memo } from 'react';
import type { TouchedFileView } from '../../../src/shared/protocol/chat';

export interface FilesTouchedProps {
  files: readonly TouchedFileView[];
  onOpen(file: string): void;
}

export const FilesTouched = memo(function FilesTouched({ files, onOpen }: FilesTouchedProps) {
  if (!files.length) return null;
  return (
    <nav className="files-touched" aria-label="Files touched">
      <span className="files-touched-label">
        {files.length} {files.length === 1 ? 'file' : 'files'} touched
      </span>
      <ul>
        {files.map((f) => (
          <li key={f.id}>
            <button
              type="button"
              className="file-chip"
              title={`${f.label}: show the changes since the session first touched it`}
              onClick={() => onOpen(f.id)}
            >
              {baseName(f.label)}
              {f.created && <span className="file-chip-new">new</span>}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
});

function baseName(label: string): string {
  return label.split(/[\\/]/).filter(Boolean).at(-1) ?? label;
}
