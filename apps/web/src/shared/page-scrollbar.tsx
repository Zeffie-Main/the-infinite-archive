import { useLayoutEffect, useRef } from "react";

// The document still owns keyboard, wheel, focus and history scrolling.
export function PageScrollbar() {
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const grab = useRef(0);

  useLayoutEffect(() => {
    const rail = track.current!;
    const handle = thumb.current!;
    const shell = rail.parentElement!;
    const footer = shell.querySelector<HTMLElement>(":scope > footer")!;
    const root = document.documentElement;
    let range = 0;
    let travel = 0;
    const sync = () => {
      handle.style.transform = `translateY(${range > 0 ? (window.scrollY / range) * travel : 0}px)`;
    };
    const measure = () => {
      range = root.scrollHeight - root.clientHeight;
      rail.hidden = range <= 0;
      if (rail.hidden) return;
      // Keep the drag distance constant even as the disclaimer scrolls into view.
      rail.style.bottom = `${footer.offsetHeight}px`;
      const height = rail.clientHeight;
      const size = Math.min(height, Math.max(32, (height * root.clientHeight) / root.scrollHeight));
      travel = height - size;
      handle.style.height = `${size}px`;
      sync();
    };
    const observer = new ResizeObserver(measure);
    for (const node of [shell, rail, footer]) observer.observe(node);
    measure();
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", sync);
      window.removeEventListener("resize", measure);
    };
  }, []);

  return (
    <div
      ref={track}
      className="page-scrollbar"
      aria-hidden="true"
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        const box = thumb.current!.getBoundingClientRect();
        if (event.target !== thumb.current) {
          window.scrollBy({ top: Math.sign(event.clientY - box.top) * window.innerHeight * 0.9 });
          return;
        }
        grab.current = event.clientY - box.top;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const rail = event.currentTarget.getBoundingClientRect();
        const travel = rail.height - thumb.current!.getBoundingClientRect().height;
        if (travel <= 0) return;
        const fraction = (event.clientY - rail.top - grab.current) / travel;
        const root = document.documentElement;
        window.scrollTo({ top: fraction * (root.scrollHeight - root.clientHeight), behavior: "instant" });
      }}
    >
      <div ref={thumb} className="page-scrollbar-thumb" />
    </div>
  );
}
