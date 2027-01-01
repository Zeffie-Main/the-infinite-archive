import { type RefObject, useLayoutEffect } from "react";

/** Publishes the measured pinned search bar and directory toolbar heights for Cards and binders. */
export function useBrowseHeights<T extends HTMLElement>(ref: RefObject<T | null>) {
  useLayoutEffect(() => {
    const screen = ref.current;
    if (!screen) return;
    let observer: ResizeObserver | null = null;
    let observedToolbar: HTMLElement | null = null;
    const sync = () => {
      if (!screen.offsetHeight) return;
      const panel = screen.querySelector<HTMLElement>(".search-panel");
      if (panel?.offsetHeight) screen.style.setProperty("--browse-search-height", `${panel.offsetHeight}px`);
      const toolbar = screen.querySelector<HTMLElement>(".directory-toolbar");
      if (toolbar !== observedToolbar) {
        if (observedToolbar) observer?.unobserve(observedToolbar);
        observedToolbar = toolbar;
        if (toolbar) observer?.observe(toolbar);
      }
      if (toolbar?.offsetHeight) screen.style.setProperty("--browse-toolbar-height", `${toolbar.offsetHeight}px`);
      else screen.style.removeProperty("--browse-toolbar-height");
    };
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(sync);
      observer.observe(screen);
      const panel = screen.querySelector<HTMLElement>(".search-panel");
      if (panel) observer.observe(panel);
    }
    sync();
    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            // Card rows change often; measure again only when the toolbar itself appears or goes.
            if (screen.querySelector(".directory-toolbar") !== observedToolbar) sync();
          });
    mutations?.observe(screen, { childList: true, subtree: true });
    return () => {
      mutations?.disconnect();
      observer?.disconnect();
      screen.style.removeProperty("--browse-search-height");
      screen.style.removeProperty("--browse-toolbar-height");
    };
  }, [ref]);
}
