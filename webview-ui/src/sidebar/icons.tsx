// Small inline icons for the sidebar (the webview has no codicon font).
// 16×16, stroke/fill = currentColor, so theme colors apply through CSS.

const svg = (children: React.ReactNode, className = '') => (
  <svg className={`ico ${className}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
    {children}
  </svg>
);

export const Chevron = ({ open }: { open: boolean }) =>
  svg(
    <path
      d="M6 4l4 4-4 4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
    `chevron${open ? ' chevron-open' : ''}`,
  );

export const Chat = () =>
  svg(
    <path
      d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />,
  );

export const Spinner = () =>
  svg(
    <>
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.8" />
      <path
        d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </>,
    'spin',
  );

export const Attention = () =>
  svg(
    <>
      <circle cx="8" cy="8" r="6" fill="currentColor" />
      <path d="M8 4.5v4.2" stroke="var(--vscode-editor-background)" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy="11.2" r="0.95" fill="var(--vscode-editor-background)" />
    </>,
  );

export const ErrorMark = () =>
  svg(
    <>
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M6 6l4 4M10 6l-4 4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </>,
  );

export const Check = () =>
  svg(
    <path
      d="M3.5 8.5l3 3 6-7"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
  );

export const External = () =>
  svg(
    <path
      d="M9 3h4v4M13 3L7.5 8.5M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
  );

export const ArchiveBox = () =>
  svg(
    <path
      d="M2.5 3.5h11v3h-11zM3.5 6.5v6a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-6M6.5 9h3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
      strokeLinecap="round"
    />,
  );

export const Plus = () =>
  svg(<path d="M8 3.5v9M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />);

export const More = () =>
  svg(
    <>
      <circle cx="3.5" cy="8" r="1.2" fill="currentColor" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.2" fill="currentColor" />
    </>,
  );

export const Tray = () =>
  svg(
    <path
      d="M2.5 9.5l1.6-5a1 1 0 0 1 1-.7h5.8a1 1 0 0 1 1 .7l1.6 5v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM2.5 9.5h3l.8 1.5h3.4l.8-1.5h3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />,
  );

export const Pulse = () =>
  svg(
    <path
      d="M1.5 8.5h3l1.5-4 3 7 1.5-3h4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />,
  );
