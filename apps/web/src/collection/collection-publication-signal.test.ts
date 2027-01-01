// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  collectionPublicationChangedEvent,
  notifyCollectionPublicationChanged,
} from "./collection-publication-signal.js";

afterEach(() => vi.restoreAllMocks());

it("announces one collection publication change per successful registration write", () => {
  const listener = vi.fn();
  window.addEventListener(collectionPublicationChangedEvent, listener);
  try {
    notifyCollectionPublicationChanged();
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(collectionPublicationChangedEvent, listener);
  }
});
