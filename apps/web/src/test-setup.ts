import { beforeEach } from "vitest";

// Existing component tests exercise Build mode as a returning visitor; the tutorial tests clear this key themselves (#324).
beforeEach(() => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem("mtg-tool.build-tutorial.v1", "done");
  } catch {
    /* A test that makes storage unavailable is testing that path itself. */
  }
});
