// Renders an assistant reply as markdown (S-18). Blocks are memoized by
// their source: while a reply streams only the last block changes, so only
// that one re-renders; completed blocks keep their DOM.

import { memo, useMemo } from 'react';
import { CodeBlock } from './CodeBlock';
import { type MdBlock, parseBlocks, renderBlock } from './mdBlocks';

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <div className="md">
      {blocks.map((b, i) => (
        // Replies only grow at the end, so the index is a stable key.
        <Block key={i} block={b} />
      ))}
    </div>
  );
});

const Block = memo(
  function Block({ block }: { block: MdBlock }) {
    if (block.kind === 'code') return <CodeBlock code={block.code} lang={block.lang} />;
    // html: false — markdown-it escapes any HTML in the source, so this markup is its own.
    return <div className="md-block" dangerouslySetInnerHTML={{ __html: renderBlock(block) }} />;
  },
  (a, b) => a.block.kind === b.block.kind && a.block.source === b.block.source,
);
