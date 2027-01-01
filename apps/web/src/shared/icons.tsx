import type { ReactNode } from "react";

const icons = {
  back: (
    <>
      <path d="M19 12H5" />
      <path d="m11 6-6 6 6 6" />
    </>
  ),
  sliders: <path d="M6 7h12M8 12h8M10 17h4" />,
  gear: (
    <>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  chat: <path d="M5 5.5h14a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H9.5L5.5 20v-3H5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2Z" />,
  picture: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.25" />
      <path d="m4.5 17.5 5-4.5 3 3 3-2.5 4 4" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16M9.5 4h5M6.5 7l1 13h9l1-13" />
      <path d="M10 11v6M14 11v6" />
    </>
  ),
  "folder-plus": (
    <>
      <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2h7A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
      <path d="M12 11v6M9 14h6" />
    </>
  ),
  "folder-move": (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M9 13h6m-2.5-2.5L15 13l-2.5 2.5" />
    </>
  ),
  "card-stack": (
    <>
      <rect x="4" y="4" width="11" height="15" rx="2" transform="rotate(-8 9.5 11.5)" />
      <rect x="8.5" y="5" width="11" height="15" rx="2" />
    </>
  ),
  "add-to-deck": (
    <>
      <rect x="4" y="3" width="16" height="18" rx="3" />
      <path d="M12 8v6m-3-3 3 3 3-3" />
    </>
  ),
  collection: (
    <>
      <path d="M4 7h16v14H4zM2 3h20v4H2z" />
      <path d="M8 14h8" />
    </>
  ),
  "collection-check": (
    <>
      <path d="M4 7h16v14H4zM2 3h20v4H2z" />
      <path d="m7 13 3.5 3.5L17 10" />
    </>
  ),
  warning: (
    <>
      <path d="M10.3 4.1a2 2 0 0 1 3.4 0l7.6 13a2 2 0 0 1-1.7 3H3.4a2 2 0 0 1-1.7-3z" />
      <path d="M12 9.5v4" />
      <path d="M12 17h.01" />
    </>
  ),
  dots: (
    <>
      <circle className="ui-icon__solid" cx="12" cy="5" r="1.75" />
      <circle className="ui-icon__solid" cx="12" cy="12" r="1.75" />
      <circle className="ui-icon__solid" cx="12" cy="19" r="1.75" />
    </>
  ),
  "window-minimise": <path d="M5 12h14" />,
  "window-maximise": <rect x="5.5" y="5.5" width="13" height="13" rx="1.5" />,
  "window-restore": (
    <>
      <path d="M8 8V5.5h10.5V16H16" />
      <rect x="5.5" y="8" width="10.5" height="10.5" rx="1.5" />
    </>
  ),
  "window-close": <path d="m6.5 6.5 11 11M17.5 6.5l-11 11" />,
  "chevron-up": <path d="M4 16l8-8 8 8" />,
  "chevron-down": <path d="M4 8l8 8 8-8" />,
  "chevron-left": <path d="m15 4-8 8 8 8" />,
  "chevron-right": <path d="m9 4 8 8-8 8" />,
  stats: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="4.5" />
      <path d="M8 7v10" />
      <path d="M8 8h8M8 11h5M8 14h7M8 17h4" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m15.8 15.8 4.7 4.7" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  book: (
    <>
      <path d="M3 5.5c3-1 6-1 9 .5 3-1.5 6-1.5 9-.5v12c-3-1-6-1-9 .5-3-1.5-6-1.5-9-.5z" />
      <path d="M12 6v12" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  pencil: (
    <>
      <path d="M5 19l1-4L16.5 4.5a2.12 2.12 0 0 1 3 3L9 18l-4 1Z" />
      <path d="m14.5 6.5 3 3" />
    </>
  ),
  blocked: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m6 6 12 12" />
    </>
  ),
  list: <path d="M5 7h14M5 12h14M5 17h14" />,
  card: <rect x="6" y="3.5" width="12" height="17" rx="2" />,
  "card-off": (
    <>
      <rect x="6" y="3.5" width="12" height="17" rx="2" />
      <path d="m4.5 4.5 15 15" />
    </>
  ),
  foil: (
    <path
      className="ui-icon__solid"
      d="M12 3.5c1 5 3.5 7.5 8.5 8.5-5 1-7.5 3.5-8.5 8.5-1-5-3.5-7.5-8.5-8.5 5-1 7.5-3.5 8.5-8.5Z"
    />
  ),
  undo: (
    <>
      <path d="M9 5 4 10l5 5" />
      <path d="M4 10h9a5 5 0 0 1 0 10h-2" />
    </>
  ),
  redo: (
    <>
      <path d="m15 5 5 5-5 5" />
      <path d="M20 10h-9a5 5 0 0 0 0 10h2" />
    </>
  ),
  flip: (
    <>
      <path d="M4 9h15m-4-4 4 4-4 4" />
      <path d="M20 15H5m4-4-4 4 4 4" />
    </>
  ),
} satisfies Record<string, ReactNode>;

type IconName = keyof typeof icons;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={`ui-icon${className ? ` ${className}` : ""}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-icon={name}
    >
      {icons[name]}
    </svg>
  );
}
