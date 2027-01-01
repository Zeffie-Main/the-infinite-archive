import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** Hover, focus and tap tooltip: Esc or leaving closes it. */
export function HoverTip({
  trigger,
  label,
  className,
  triggerClassName,
  children,
  tag = "button",
  hoverTarget = "parent",
}: {
  trigger: ReactNode;
  /** The trigger's accessible name when its content is only a glyph. */
  label?: string;
  className: string;
  triggerClassName: string;
  children: ReactNode;
  tag?: "button" | "span";
  hoverTarget?: "parent" | "self";
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const target = hoverTarget === "parent" ? triggerRef.current?.parentElement : triggerRef.current;
    if (!target) return;
    const show = () => setOpen(true);
    const hide = () => {
      if (document.activeElement !== triggerRef.current) setOpen(false);
    };
    target.addEventListener("mouseenter", show);
    target.addEventListener("mouseleave", hide);
    return () => {
      target.removeEventListener("mouseenter", show);
      target.removeEventListener("mouseleave", hide);
    };
  }, [hoverTarget]);
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !tooltip.current) return;
    const anchor = triggerRef.current.getBoundingClientRect();
    const box = tooltip.current.getBoundingClientRect();
    const scale = tooltip.current.currentCSSZoom ?? 1;
    tooltip.current.style.left = `${Math.max(16, Math.min(anchor.left / scale, (window.innerWidth - box.width) / scale - 16))}px`;
    tooltip.current.style.top = `${
      anchor.top > box.height + 24 * scale ? (anchor.top - box.height) / scale - 8 : anchor.bottom / scale + 8
    }px`;
    const dismiss = () => setOpen(false);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    // Controls inside the tip (the report button and its dialog) keep their own keys.
    const target = event.target;
    if (
      target instanceof Element &&
      target !== triggerRef.current &&
      target.closest("button, a[href], input, select, textarea, summary")
    )
      return;
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (tag === "span" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      setOpen(true);
    }
  };
  const common = {
    "aria-label": label,
    "aria-describedby": open ? id : undefined,
    onFocus: () => setOpen(true),
    onBlur: () => setOpen(false),
    onClick: () => setOpen(true),
    onKeyDown,
  };
  return (
    <span className={className}>
      {tag === "button" ? (
        <button
          type="button"
          ref={(node) => {
            triggerRef.current = node;
          }}
          className={triggerClassName}
          {...common}
        >
          {trigger}
        </button>
      ) : (
        <span
          ref={(node) => {
            triggerRef.current = node;
          }}
          className={triggerClassName}
          role="button"
          tabIndex={0}
          {...common}
        >
          {trigger}
        </span>
      )}
      {open && (
        <span ref={tooltip} id={id} role="tooltip" className="validation-fix-tooltip">
          {children}
        </span>
      )}
    </span>
  );
}
