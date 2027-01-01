import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applicationDataFolder, bundleRoot, resolveDataRoot, selectionFile } from "./config.js";

const localAppData = resolve("local-app-data");
const electronProcess = process as NodeJS.Process & { defaultApp?: boolean; resourcesPath?: string };
const original = { defaultApp: electronProcess.defaultApp, resourcesPath: electronProcess.resourcesPath };

afterEach(() => {
  electronProcess.defaultApp = original.defaultApp;
  electronProcess.resourcesPath = original.resourcesPath;
});

describe("resolveDataRoot", () => {
  it("uses an absolute MTG_TOOL_DATA_ROOT instead of LOCALAPPDATA", () => {
    const configured = resolve("configured-data-root");
    expect(resolveDataRoot({ MTG_TOOL_DATA_ROOT: configured, LOCALAPPDATA: localAppData })).toBe(configured);
  });

  it.runIf(process.platform === "win32")("defaults to The Infinite Archive under LOCALAPPDATA", () => {
    expect(resolveDataRoot({ LOCALAPPDATA: localAppData })).toBe(join(localAppData, applicationDataFolder));
  });

  it("refuses a relative MTG_TOOL_DATA_ROOT", () => {
    expect(() => resolveDataRoot({ MTG_TOOL_DATA_ROOT: "relative-root", LOCALAPPDATA: localAppData })).toThrow(
      /must be an absolute path/,
    );
  });

  it.runIf(process.platform === "linux")("defaults to XDG_DATA_HOME, then ~/.local/share, on Linux", () => {
    const share = resolve("xdg-share");
    expect(resolveDataRoot({ XDG_DATA_HOME: share })).toBe(join(share, applicationDataFolder));
    expect(resolveDataRoot({ XDG_DATA_HOME: "relative" })).toBe(
      join(homedir(), ".local", "share", applicationDataFolder),
    );
  });

  it.runIf(process.platform === "win32")("refuses a missing LOCALAPPDATA", () => {
    expect(() => resolveDataRoot({})).toThrow(/LOCALAPPDATA is required/);
  });

  it("resolves Linux and macOS defaults with that platform's path rules", () => {
    const home = "/home/player";
    expect(resolveDataRoot({ XDG_DATA_HOME: "/xdg/share" }, "linux", home)).toBe(
      posix.join("/xdg/share", applicationDataFolder),
    );
    expect(resolveDataRoot({ XDG_DATA_HOME: "relative-share" }, "linux", home)).toBe(
      posix.join(home, ".local", "share", applicationDataFolder),
    );
    expect(resolveDataRoot({}, "linux", home)).toBe(posix.join(home, ".local", "share", applicationDataFolder));
    expect(resolveDataRoot({}, "darwin", home)).toBe(
      posix.join(home, "Library", "Application Support", applicationDataFolder),
    );
  });

  it("requires an absolute home only when Linux or macOS needs it", () => {
    for (const platform of ["linux", "darwin"] as const) {
      for (const home of ["", "relative-home"]) {
        expect(() => resolveDataRoot({}, platform, home)).toThrow(
          /A home folder is required to choose the application data root/,
        );
      }
    }
    expect(() => resolveDataRoot({ XDG_DATA_HOME: "relative-share" }, "linux", "")).toThrow(
      /A home folder is required to choose the application data root/,
    );
    expect(resolveDataRoot({ XDG_DATA_HOME: "/xdg/share" }, "linux", "")).toBe(
      posix.join("/xdg/share", applicationDataFolder),
    );
    expect(resolveDataRoot({ MTG_TOOL_DATA_ROOT: "/isolated" }, "darwin", "")).toBe("/isolated");
  });

  it("treats other platforms like Windows", () => {
    const local = "C:\\Users\\player\\AppData\\Local";
    expect(resolveDataRoot({ LOCALAPPDATA: local }, "freebsd")).toBe(win32.join(local, applicationDataFolder));
    expect(() => resolveDataRoot({}, "freebsd")).toThrow(/LOCALAPPDATA is required/);
  });

  it("matches the live-smoke data root rule across platforms and inputs", async () => {
    const liveSmoke = new URL("../../../scripts/live-smoke.mjs", import.meta.url).href;
    const { resolveAppDataRoot } = (await import(liveSmoke)) as {
      resolveAppDataRoot: (environment: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string) => string;
    };
    const windowsLocalAppData = "C:\\Users\\player\\AppData\\Local";
    const cases: {
      platform: NodeJS.Platform;
      environment: NodeJS.ProcessEnv;
      home: string;
      expected: string | "throws";
    }[] = [
      {
        platform: "win32",
        environment: { MTG_TOOL_DATA_ROOT: "C:\\isolated-data", LOCALAPPDATA: windowsLocalAppData },
        home: "",
        expected: "C:\\isolated-data",
      },
      {
        platform: "win32",
        environment: { LOCALAPPDATA: windowsLocalAppData },
        home: "",
        expected: win32.join(windowsLocalAppData, applicationDataFolder),
      },
      { platform: "win32", environment: {}, home: "", expected: "throws" },
      {
        platform: "linux",
        environment: { MTG_TOOL_DATA_ROOT: "/isolated-data" },
        home: "",
        expected: "/isolated-data",
      },
      {
        platform: "linux",
        environment: { XDG_DATA_HOME: "/xdg/share" },
        home: "",
        expected: posix.join("/xdg/share", applicationDataFolder),
      },
      {
        platform: "linux",
        environment: { XDG_DATA_HOME: "relative-share" },
        home: "/home/player",
        expected: posix.join("/home/player", ".local", "share", applicationDataFolder),
      },
      {
        platform: "linux",
        environment: {},
        home: "/home/player",
        expected: posix.join("/home/player", ".local", "share", applicationDataFolder),
      },
      { platform: "linux", environment: {}, home: "", expected: "throws" },
      {
        platform: "linux",
        environment: { XDG_DATA_HOME: "relative-share" },
        home: "relative-home",
        expected: "throws",
      },
      {
        platform: "linux",
        environment: { MTG_TOOL_DATA_ROOT: "relative-data" },
        home: "/home/player",
        expected: "throws",
      },
      {
        platform: "darwin",
        environment: {},
        home: "/Users/player",
        expected: posix.join("/Users/player", "Library", "Application Support", applicationDataFolder),
      },
      {
        platform: "darwin",
        environment: { XDG_DATA_HOME: "/xdg/share" },
        home: "/Users/player",
        expected: posix.join("/Users/player", "Library", "Application Support", applicationDataFolder),
      },
      {
        platform: "darwin",
        environment: { MTG_TOOL_DATA_ROOT: "/isolated-data" },
        home: "",
        expected: "/isolated-data",
      },
      { platform: "darwin", environment: {}, home: "", expected: "throws" },
      {
        platform: "darwin",
        environment: {},
        home: "relative-home",
        expected: "throws",
      },
      {
        platform: "freebsd",
        environment: { LOCALAPPDATA: windowsLocalAppData },
        home: "",
        expected: win32.join(windowsLocalAppData, applicationDataFolder),
      },
      { platform: "freebsd", environment: {}, home: "/home/player", expected: "throws" },
    ];
    const attempt = (run: () => string) => {
      try {
        return { folder: run() };
      } catch {
        return { threw: true };
      }
    };
    for (const input of cases) {
      const configResult = attempt(() => resolveDataRoot(input.environment, input.platform, input.home));
      const scriptResult = attempt(() => resolveAppDataRoot(input.environment, input.platform, input.home));
      expect(scriptResult).toEqual(configResult);
      expect(configResult).toEqual(input.expected === "throws" ? { threw: true } : { folder: input.expected });
    }
  });

  it("uses the explicit selection file when the launch environment supplies one", () => {
    const explicit = resolve("selection.json");
    expect(selectionFile(resolve("data"), { MTG_TOOL_APPLICATION_SELECTION: explicit })).toBe(explicit);
    expect(selectionFile(resolve("data"), {})).toBe(join(resolve("data"), "application-selection.json"));
  });
});

describe("bundleRoot", () => {
  it("prefers an absolute MTG_DESKTOP_BUNDLE", () => {
    const configured = resolve("staged-bundle");
    expect(bundleRoot({ MTG_DESKTOP_BUNDLE: configured })).toBe(configured);
  });

  it("refuses a relative MTG_DESKTOP_BUNDLE", () => {
    expect(() => bundleRoot({ MTG_DESKTOP_BUNDLE: "relative-bundle" })).toThrow(/must name an absolute/);
  });

  it("falls back to resources/bundle when packaged", () => {
    const resourcesPath = resolve("installed", "resources");
    electronProcess.defaultApp = false;
    electronProcess.resourcesPath = resourcesPath;
    expect(bundleRoot({})).toBe(join(resourcesPath, "bundle"));
  });

  it("refuses the unpackaged fallback", () => {
    electronProcess.defaultApp = true;
    electronProcess.resourcesPath = resolve("electron", "resources");
    expect(() => bundleRoot({})).toThrow(/when the app is not packaged/);
  });

  it("refuses when packaged without resourcesPath", () => {
    electronProcess.defaultApp = false;
    electronProcess.resourcesPath = undefined;
    expect(() => bundleRoot({})).toThrow(/process\.resourcesPath is required/);
  });
});
