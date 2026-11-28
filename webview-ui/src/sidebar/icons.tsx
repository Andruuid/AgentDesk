// Sidebar icons: real codicons (the same ones the old native tree used),
// from the bundled @vscode/codicons font. Its CSS is imported in main.tsx;
// Vite emits codicon.ttf next to sidebar.css (allowed by the CSP font-src).
// Color comes from `currentColor`, so theme colors apply through CSS.

export function Codicon({ name, className = '', spin = false }: { name: string; className?: string; spin?: boolean }) {
  return (
    <i
      className={`ico codicon codicon-${name}${spin ? ' codicon-modifier-spin' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  );
}

export const Chevron = ({ open }: { open: boolean }) => (
  <Codicon name="chevron-right" className={`chevron${open ? ' chevron-open' : ''}`} />
);
export const Chat = () => <Codicon name="comment-discussion" />;
export const Spinner = () => <Codicon name="loading" spin />;
export const Attention = () => <Codicon name="question" />;
export const ErrorMark = () => <Codicon name="comment-unresolved" />;
export const Check = () => <Codicon name="pass" />;
export const External = () => <Codicon name="link-external" />;
export const ArchiveBox = () => <Codicon name="archive" />;
export const Restore = () => <Codicon name="discard" />;
export const Plus = () => <Codicon name="add" />;
export const More = () => <Codicon name="ellipsis" />;
export const Tray = () => <Codicon name="inbox" />;
export const Pulse = () => <Codicon name="pulse" />;
export const Warning = () => <Codicon name="warning" />;
export const Search = () => <Codicon name="search" />;
