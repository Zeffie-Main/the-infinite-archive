// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  preloadDeckFronts,
  preloadDeckImages,
  preloadedImageUrls,
  resetPreloadedImages,
  visibleImagesSettled,
} from "./image-preload.js";

const idleCallbacks: Array<() => void> = [];
const images: FakeImage[] = [];
let decode: () => Promise<void>;

class FakeImage {
  src = "";
  decoding = "";
  fetchPriority = "";
  constructor() {
    images.push(this);
  }
  decode() {
    return decode();
  }
}

beforeEach(() => {
  resetPreloadedImages();
  images.length = 0;
  idleCallbacks.length = 0;
  decode = () => Promise.resolve();
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => idleCallbacks.push(callback));
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

test("retains at most 600 images and evicts the oldest", async () => {
  const { signal } = new AbortController();
  for (let index = 0; index < 601; index += 12) {
    const count = Math.min(12, 601 - index);
    const urls = Array.from({ length: count }, (_, offset) => `/api/images/${index + offset}.png`);
    await preloadDeckImages(urls, new Set(), signal, "back");
  }
  const retained = preloadedImageUrls();
  expect(retained).toHaveLength(600);
  expect(retained[0]).toBe("/api/images/1.png");
  expect(retained.at(-1)).toBe("/api/images/600.png");
});

test("starts preferred backs before idle alternates and shares four transfer slots across runs", async () => {
  const finishes: Array<() => void> = [];
  decode = () => new Promise((resolve) => finishes.push(resolve));
  const controller = new AbortController();
  const signal = controller.signal;
  const alternate = preloadDeckImages(["alternate"], new Set(), signal, "alternate");
  const backs = preloadDeckImages(["b1", "b2", "b3", "b4", "b5"], new Set(), signal, "back");
  expect(images.map(({ src }) => src)).toEqual(["b1", "b2", "b3", "b4"]);
  expect(images.every(({ fetchPriority }) => fetchPriority === "low")).toBe(true);
  idleCallbacks.shift()?.();
  await Promise.resolve();
  expect(images).toHaveLength(4);

  finishes.shift()?.();
  await backs;
  expect(images.at(-1)?.src).toBe("b5");
  finishes.shift()?.();
  await alternate;
  expect(images.map(({ src }) => src)).toEqual(["b1", "b2", "b3", "b4", "b5", "alternate"]);
  for (const finish of finishes) finish();
  await Promise.allSettled([backs, alternate]);
});

test("caps backs at 12 and alternates at 16 in four-request idle slices, across repeated calls", async () => {
  const { signal } = new AbortController();
  const backs = new Set<string>();
  await preloadDeckImages(
    Array.from({ length: 20 }, (_, index) => `back-${index}`),
    backs,
    signal,
    "back",
  );
  await preloadDeckImages(["extra-back"], backs, signal, "back");
  expect(backs.size).toBe(12);

  let idleSlices = 0;
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => {
    idleSlices += 1;
    callback();
  });
  const alternates = new Set<string>();
  const urls = Array.from({ length: 30 }, (_, index) => `alt-${index}`);
  await preloadDeckImages([...urls, ...urls], alternates, signal, "alternate");
  await preloadDeckImages(["extra-alternate"], alternates, signal, "alternate");
  expect(alternates.size).toBe(16);
  expect(idleSlices).toBe(4);
  expect(images).toHaveLength(28);
});

test("marks the first landed viewport warm-ups high priority and the rest low", async () => {
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => callback());
  const { signal } = new AbortController();
  await preloadDeckImages(["landed", "rest"], new Set(), signal, "alternate", 1);
  expect(images.map(({ src, fetchPriority }) => [src, fetchPriority])).toEqual([
    ["landed", "high"],
    ["rest", "low"],
  ]);
});

test("a failed decode releases its slot and a later deck may retry the image", async () => {
  const { signal } = new AbortController();
  const attempted = new Set<string>();
  decode = () => Promise.reject(new Error("missing"));
  await preloadDeckImages(["missing", "one", "two", "three", "four"], attempted, signal, "back");
  await vi.waitFor(() => expect(preloadedImageUrls()).toEqual([]));

  decode = () => Promise.resolve();
  await preloadDeckImages(["missing"], attempted, signal, "back");
  expect(preloadedImageUrls()).toEqual([]);
  await preloadDeckImages(["missing", "missing"], new Set(), signal, "back");
  expect(preloadedImageUrls()).toEqual(["missing"]);
  expect(images).toHaveLength(6);
});

test("preloads the first screen's fronts at high priority, once each", async () => {
  const { signal } = new AbortController();
  await preloadDeckFronts(["front-a", "front-b", "front-a"], signal);

  expect(images.map(({ src, fetchPriority }) => [src, fetchPriority])).toEqual([
    ["front-a", "high"],
    ["front-b", "high"],
  ]);
});

test("skips warm-up for art already painted in view", async () => {
  const { signal } = new AbortController();
  await preloadDeckImages(["/visible", "/warm"], new Set(), signal, "back", 0, new Set(["/visible"]));

  expect(preloadedImageUrls()).toEqual(["/warm"]);
});

test("a deck change cancels warm-up before its idle slice", async () => {
  const controller = new AbortController();
  const pending = preloadDeckImages(["late"], new Set(), controller.signal, "alternate");
  controller.abort();
  idleCallbacks.shift()?.();
  await pending;
  expect(images).toHaveLength(0);
});

function picture({
  complete = false,
  width = 100,
  top = 10,
  bottom = 60,
}: {
  complete?: boolean;
  width?: number;
  top?: number;
  bottom?: number;
} = {}) {
  const host = document.createElement("div");
  host.className = "build-workspace";
  const image = document.createElement("img");
  Object.defineProperty(image, "complete", { value: complete, configurable: true });
  image.getBoundingClientRect = () => ({ width, top, bottom }) as DOMRect;
  host.append(image);
  document.body.append(host);
  return image;
}

test("visibleImagesSettled resolves at once with no pending picture", async () => {
  vi.useFakeTimers();
  picture({ complete: true });
  picture({ width: 0 });
  await expect(visibleImagesSettled(".build-workspace img", 5000)).resolves.toBeUndefined();
});

test.each(["load", "error"] as const)(
  "visibleImagesSettled waits for a visible picture and resolves on %s",
  async (event) => {
    const image = picture();
    let settled = false;
    const pending = visibleImagesSettled(".build-workspace img").then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    image.dispatchEvent(new Event(event));
    await pending;
    expect(settled).toBe(true);
  },
);

test("visibleImagesSettled ignores an off-screen pending picture", async () => {
  vi.useFakeTimers();
  picture({ top: -100, bottom: -1 });
  picture({ top: window.innerHeight + 1, bottom: window.innerHeight + 50 });
  await expect(visibleImagesSettled(".build-workspace img", 5000)).resolves.toBeUndefined();
});

test("visibleImagesSettled resolves after limitMs when a picture never finishes", async () => {
  vi.useFakeTimers();
  picture();
  let settled = false;
  const pending = visibleImagesSettled(".build-workspace img", 1000).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(settled).toBe(true);
});
