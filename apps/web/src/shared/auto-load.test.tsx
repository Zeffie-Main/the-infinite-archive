// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadMore, useWholeRows } from "./auto-load.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let columns = "100px 100px 100px 100px 100px 100px 100px";
let resizeObservers: FakeResizeObserver[] = [];
let intersectionObservers: FakeIntersectionObserver[] = [];

class FakeResizeObserver {
  active = true;
  constructor(private readonly callback: () => void) {
    resizeObservers.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    this.active = false;
  }
  trigger() {
    if (this.active) this.callback();
  }
}

class FakeIntersectionObserver {
  active = true;
  root = null;
  rootMargin = "";
  thresholds = [];
  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    intersectionObservers.push(this);
  }
  observe() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
  disconnect() {
    this.active = false;
  }
  trigger(isIntersecting = true) {
    if (!this.active) return;
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

const activeResize = () => resizeObservers.filter((observer) => observer.active).at(-1);
const activeIntersection = () => intersectionObservers.filter((observer) => observer.active).at(-1);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  columns = "100px 100px 100px 100px 100px 100px 100px";
  resizeObservers = [];
  intersectionObservers = [];
  vi.stubGlobal("ResizeObserver", class extends FakeResizeObserver {});
  vi.stubGlobal("IntersectionObserver", class extends FakeIntersectionObserver {});
  vi.stubGlobal("getComputedStyle", () => ({ gridTemplateColumns: columns }) as CSSStyleDeclaration);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function WholeRowsProbe({ count, hasMore }: { count: number; hasMore: boolean }) {
  const grid = useRef<HTMLDivElement>(null);
  const rendered = useWholeRows(grid, count, hasMore);
  return (
    <div>
      <div ref={grid} />
      <span data-testid="rendered">{rendered}</span>
    </div>
  );
}

const renderedValue = () => container.querySelector('[data-testid="rendered"]')!.textContent;

const renderProbe = async (count: number, hasMore: boolean) => {
  await act(async () => root.render(<WholeRowsProbe count={count} hasMore={hasMore} />));
};

describe("useWholeRows", () => {
  it("renders whole rows while more cards are coming", async () => {
    await renderProbe(60, true);
    expect(renderedValue()).toBe("56");
  });

  it("shows every card once nothing more is coming", async () => {
    await renderProbe(60, false);
    expect(renderedValue()).toBe("60");
  });

  it("shows the cards there are when fewer than one row is loaded", async () => {
    await renderProbe(3, true);
    expect(renderedValue()).toBe("3");
  });

  it("re-measures when the columns change", async () => {
    await renderProbe(60, true);
    expect(renderedValue()).toBe("56");
    columns = "100px 100px 100px 100px 100px";
    await act(async () => activeResize()!.trigger());
    expect(renderedValue()).toBe("60");
  });

  it("treats an empty or none grid template as one column", async () => {
    columns = "none";
    await renderProbe(60, true);
    expect(renderedValue()).toBe("60");
  });
});

describe("LoadMore", () => {
  it("renders nothing when there is no more to load", async () => {
    await act(async () =>
      root.render(<LoadMore hasMore={false} loading={false} failed={false} onLoad={vi.fn()} shown={60} total={60} />),
    );
    expect(container.innerHTML).toBe("");
  });

  it("calls onLoad from an in-range sentinel and loads again after a batch arrives", async () => {
    const onLoad = vi.fn();
    const render = async (shown: number, loading: boolean) =>
      act(async () =>
        root.render(<LoadMore hasMore loading={loading} failed={false} onLoad={onLoad} shown={shown} total={320} />),
      );
    await render(56, false);
    const first = activeIntersection()!;
    expect(first.options.root).toBeNull();
    expect(first.options.rootMargin).toBe(`0px 0px ${window.innerHeight * 2}px 0px`);
    await act(async () => first.trigger());
    expect(onLoad).toHaveBeenCalledTimes(1);

    await render(56, true);
    expect(activeIntersection()).toBeUndefined();

    await render(112, false);
    await act(async () => activeIntersection()!.trigger());
    expect(onLoad).toHaveBeenCalledTimes(2);
  });

  it("does not call onLoad while loading or after a failure", async () => {
    const onLoad = vi.fn();
    const render = async (loading: boolean, failed: boolean) =>
      act(async () =>
        root.render(<LoadMore hasMore loading={loading} failed={failed} onLoad={onLoad} shown={56} total={320} />),
      );
    await render(true, false);
    expect(activeIntersection()).toBeUndefined();
    expect(container.querySelector(".show-more")!.textContent).toContain("Loading…");
    await render(false, true);
    expect(activeIntersection()).toBeUndefined();
    expect(onLoad).not.toHaveBeenCalled();
  });

  it("retries from the button only after a failure and keeps the shown count", async () => {
    const onLoad = vi.fn();
    await act(async () =>
      root.render(<LoadMore hasMore loading={false} failed onLoad={onLoad} shown={56} total={320} />),
    );
    expect(activeIntersection()).toBeUndefined();
    const button = container.querySelector<HTMLButtonElement>(".show-more")!;
    expect(button.textContent).toContain("Try again");
    expect(button.textContent).toContain("56 of 320 shown");
    await act(async () => button.click());
    expect(onLoad).toHaveBeenCalledTimes(1);
  });
});
