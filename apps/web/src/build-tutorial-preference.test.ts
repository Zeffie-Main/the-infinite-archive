// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const key = "mtg-tool.build-tutorial.v1";

async function preference() {
  vi.resetModules();
  return import("./build-tutorial-preference.js");
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("build tutorial preference", () => {
  it("offers the window with nothing, unknown or unreadable storage", async () => {
    let { readBuildTutorialVisit } = await preference();
    expect(readBuildTutorialVisit()).toBe("offer");

    window.localStorage.setItem(key, "bogus");
    ({ readBuildTutorialVisit } = await preference());
    expect(readBuildTutorialVisit()).toBe("offer");

    const getItem = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readBuildTutorialVisit()).toBe("offer");
    getItem.mockRestore();
  });

  it("reads closed as the reminder line and done as nothing", async () => {
    window.localStorage.setItem(key, "closed");
    const { readBuildTutorialVisit } = await preference();
    expect(readBuildTutorialVisit()).toBe("reminder");

    window.localStorage.setItem(key, "done");
    vi.resetModules();
    const next = await import("./build-tutorial-preference.js");
    expect(next.readBuildTutorialVisit()).toBe("none");
  });

  it("writes both values back to storage", async () => {
    const { readBuildTutorialVisit, writeBuildTutorialPreference } = await preference();
    writeBuildTutorialPreference("closed");
    expect(window.localStorage.getItem(key)).toBe("closed");
    expect(readBuildTutorialVisit()).toBe("reminder");
    writeBuildTutorialPreference("done");
    expect(window.localStorage.getItem(key)).toBe("done");
    expect(readBuildTutorialVisit()).toBe("none");
  });

  it("keeps the last written value in memory when storage cannot be written", async () => {
    const { readBuildTutorialVisit, writeBuildTutorialPreference } = await preference();
    const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => writeBuildTutorialPreference("closed")).not.toThrow();
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(readBuildTutorialVisit()).toBe("reminder");
    expect(() => writeBuildTutorialPreference("done")).not.toThrow();
    expect(readBuildTutorialVisit()).toBe("none");
    setItem.mockRestore();
  });
});
