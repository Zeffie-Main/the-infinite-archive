import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icons.js";
import "./quick-options.css";

/** The search bar's sliders button and its one-choice options box. */
export function QuickOptions({
  groupPrintings,
  onChange,
}: {
  /** True selects One per card; false selects Every printing. */
  groupPrintings: boolean;
  onChange: (groupPrintings: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const labelId = useId();
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);
  return (
    <div className="quick-options" ref={root}>
      <button
        ref={toggle}
        type="button"
        className="quick-options-toggle"
        aria-label="Search options"
        title="Search options"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="sliders" className="sliders-icon" />
      </button>
      <div id={panelId} className="quick-options-panel" hidden={!open}>
        <span id={labelId} className="quick-options-label">
          Show
        </span>
        <div className="view-switch" role="group" aria-label="Show">
          <button type="button" aria-pressed={groupPrintings} onClick={() => onChange(true)}>
            One per card
          </button>
          <button type="button" aria-pressed={!groupPrintings} onClick={() => onChange(false)}>
            Every printing
          </button>
        </div>
      </div>
    </div>
  );
}
