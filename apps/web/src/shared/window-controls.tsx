import { type MouseEvent, type PointerEvent, useEffect, useState } from "react";
import { Icon } from "./icons.js";

export type WindowControlsApi = {
  minimise: () => void;
  toggleMaximise: () => void;
  close: () => void;
  /** Windows only: the app moves its own window, so the top bar can show the app's cursor. */
  drag?: ((phase: "start" | "move" | "end") => void) | undefined;
  onMaximisedChange: (listener: (maximised: boolean) => void) => () => void;
};

function windowControls(): WindowControlsApi | undefined {
  return (window as Window & { archiveShell?: { windowControls?: WindowControlsApi } }).archiveShell?.windowControls;
}

type CloseDecision = () => Promise<boolean | "unsaved">;
type CloseShell = { onCloseRequest?: (decide: CloseDecision) => () => void };
/** The shell holds one handler, so the pages with something to save share it; a page's newer decision replaces its own. */
const closeDecisions = new WeakMap<CloseShell, Map<string, CloseDecision>>();

/** Desktop Close and Quit ask the page here before the engine drains (#1682); resolve true to allow it or "unsaved" so the shell asks. A no-op in the browser. */
export function onDesktopCloseRequest(decide: CloseDecision, page = "deck"): () => void {
  const shell = (window as Window & { archiveShell?: CloseShell }).archiveShell;
  if (!shell?.onCloseRequest) return () => undefined;
  const decisions = closeDecisions.get(shell) ?? new Map<string, CloseDecision>();
  closeDecisions.set(shell, decisions);
  const askEach: CloseDecision = async () => {
    for (const decision of [...decisions.values()]) {
      const answer = await decision();
      if (answer !== true) return answer;
    }
    return true;
  };
  decisions.set(page, decide);
  const stop = shell.onCloseRequest(decisions.size > 1 ? askEach : decide);
  return () => {
    if (decisions.get(page) === decide) decisions.delete(page);
    stop();
    if (decisions.size) shell.onCloseRequest!(askEach);
  };
}

/** The desktop shell draws the title bar; the browser dev shell keeps the plain top bar. */
export function hasWindowControls(): boolean {
  return Boolean(windowControls());
}

const isEmptyBar = (event: { currentTarget: Element; target: EventTarget }) => {
  const target = event.target as Element;
  if (!event.currentTarget.contains(target)) return false;
  const hit = target.closest("a, button, input, dialog, [role=dialog], [popover], .window-controls");
  return !hit || !event.currentTarget.contains(hit);
};

/** Props that let the top bar's empty space move the window. A double click does not maximize; the button and top-edge drag stay. */
export function windowDragProps() {
  const api = windowControls();
  const drag = api?.drag;
  if (!drag) return {};
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || !isEmptyBar(event)) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag("start");
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) drag("move");
    },
    onLostPointerCapture: () => drag("end"),
    // Keeps the bar's text from being selected and the focus where it was, like a native title bar.
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      if (isEmptyBar(event)) event.preventDefault();
    },
  };
}

export function WindowControls() {
  const [api] = useState(windowControls);
  const [maximised, setMaximised] = useState(false);
  useEffect(() => api?.onMaximisedChange(setMaximised), [api]);
  if (!api) return null;
  const label = maximised ? "Restore window" : "Maximise window";
  return (
    <div className="window-controls">
      <button
        type="button"
        className="window-control-button"
        aria-label="Minimise window"
        title="Minimise"
        onClick={() => api.minimise()}
      >
        <Icon name="window-minimise" className="ui-icon--button" />
      </button>
      <button
        type="button"
        className="window-control-button"
        aria-label={label}
        title={maximised ? "Restore" : "Maximise"}
        onClick={() => api.toggleMaximise()}
      >
        {maximised ? (
          <Icon name="window-restore" className="ui-icon--button" />
        ) : (
          <Icon name="window-maximise" className="ui-icon--button" />
        )}
      </button>
      <button
        type="button"
        className="window-control-button window-control-button--close"
        aria-label="Close window"
        title="Close"
        onClick={() => api.close()}
      >
        <Icon name="window-close" className="ui-icon--button" />
      </button>
    </div>
  );
}
