const cursorKey = "mtg-tool.cursor.v1";

// Drawn on a 32-unit grid and shown at this many pixels.
const size = 26;
const edge = "#141414";
const gem = (accent: string, bright: string) =>
  `<path d="M3.5 3L25 13L15.2 16.4L11.4 26.4Z" fill="${edge}" stroke="${edge}" stroke-width="3.4"/>` +
  `<path d="M3.5 3L15.2 16.4L11.4 26.4Z" fill="${bright}"/><path d="M3.5 3L25 13L15.2 16.4Z" fill="${accent}"/>` +
  `<path d="M3.5 3L10.4 19.6L11.4 26.4Z" fill="#fff" opacity=".45"/><path d="M3.5 3L19 13.2L25 13Z" opacity=".22"/>`;
/** Draws the lines twice, so each shape keeps a dark edge on light card art. */
const outlined = (paths: string, color: string, width: number) =>
  `<g fill="none"><g stroke="${edge}" stroke-width="${width + 3}">${paths}</g><g stroke="${color}" stroke-width="${width}">${paths}</g></g>`;

/** Each drawing with its hot spot; the name is also the system cursor it falls back to. */
const drawings: Record<string, [[number, number], (accent: string, bright: string) => string]> = {
  default: [[3, 2], gem],
  pointer: [
    [3, 2],
    (accent, bright) =>
      `${gem(accent, bright)}<path d="M23 16.5Q23 23 29.5 23Q23 23 23 29.5Q23 23 16.5 23Q23 23 23 16.5Z" fill="#fff" stroke="${edge}" stroke-width="2" paint-order="stroke"/>`,
  ],
  text: [[16, 16], (accent) => outlined('<path d="M11 5q4 0 5 2q1-2 5-2M11 27q4 0 5-2q1 2 5 2M16 7V25"/>', accent, 2)],
  "not-allowed": [
    [16, 16],
    (accent) => outlined('<circle cx="16" cy="16" r="10"/><path d="M9 9L23 23"/>', accent, 2.6),
  ],
  progress: [
    [3, 2],
    (accent, bright) =>
      gem(accent, bright) +
      outlined(
        '<path d="M19.5 17.5H29.5M19.5 29.5H29.5M20.8 17.5Q20.8 21 24.5 23.5Q28.2 21 28.2 17.5M20.8 29.5Q20.8 26 24.5 23.5Q28.2 26 28.2 29.5"/>',
        bright,
        1.5,
      ),
  ],
  "zoom-in": [
    [13, 13],
    (accent) =>
      outlined('<circle cx="13" cy="13" r="8.6"/><path d="M20 20L27.5 27.5M13 9.5V16.5M9.5 13H16.5"/>', accent, 2.2),
  ],
  help: [
    [3, 2],
    (accent, bright) =>
      gem(accent, bright) +
      outlined('<path d="M20.5 20a3.2 3.2 0 1 1 4.6 2.9q-1.5 .8-1.5 2.4M23.6 29v.1"/>', bright, 2),
  ],
};

export function readCursorPreference(): boolean {
  try {
    return window.localStorage.getItem(cursorKey) !== "off";
  } catch {
    return true;
  }
}

/** Sets one `--cursor-*` per drawing in the current accent; without them the CSS falls back to the system cursors. */
export function applyCursors(enabled = readCursorPreference()): void {
  const root = document.documentElement;
  const computed = getComputedStyle(root);
  const accent = computed.getPropertyValue("--accent").trim();
  const bright = computed.getPropertyValue("--accent-bright").trim();
  root.toggleAttribute("data-custom-cursor", Boolean(enabled && accent && bright));
  for (const [name, [hotSpot, draw]] of Object.entries(drawings)) {
    if (!enabled || !accent || !bright) {
      root.style.removeProperty(`--cursor-${name}`);
      continue;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32" stroke-linecap="round" stroke-linejoin="round">${draw(accent, bright)}</svg>`;
    root.style.setProperty(
      `--cursor-${name}`,
      `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${hotSpot.map((at) => Math.round((at * size) / 32)).join(" ")}, ${name}`,
    );
  }
}

export function writeCursorPreference(enabled: boolean): void {
  try {
    if (enabled) window.localStorage.removeItem(cursorKey);
    else window.localStorage.setItem(cursorKey, "off");
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
  applyCursors(enabled);
}
