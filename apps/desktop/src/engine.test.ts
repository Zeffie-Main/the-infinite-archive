import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planEngineLaunch, restartOntoSelection } from "./engine.js";
import type { ApplicationSelection } from "./selection.js";

const sha = "a".repeat(64);
const selection: ApplicationSelection = {
  checkpoint: { path: resolve("store", "initialization.json"), sha256: sha },
  backupDirectory: resolve("backups"),
  mediaDirectory: resolve("media"),
};

describe("planEngineLaunch", () => {
  it("starts the first-run entry when no selection exists", () => {
    const plan = planEngineLaunch({
      selection: undefined,
      bundle: resolve("bundle"),
      dataRoot: resolve("data"),
      environment: {},
      port: 4123,
      upgrade: true,
    });
    expect(plan.entry).toBe(resolve("bundle", "apps", "api", "src", "index.js"));
    expect(plan.arguments).toEqual([]);
    expect(plan.environment).toMatchObject({
      MTG_TOOL_DATA_ROOT: resolve("data"),
      MTG_TOOL_FIRST_RUN: "1",
      MTG_TOOL_PORT: "4123",
      MTG_TOOL_UPGRADE: "1",
      SQLITE_USE_URI: "1",
      // The installer's prebuilt card data sits beside the runtime bundle (#901).
      MTG_TOOL_BUNDLED_CATALOG: resolve("catalog-bundle"),
    });
  });

  it("does not ask for a migration backup when the version record is current", () => {
    const plan = planEngineLaunch({
      selection,
      bundle: resolve("bundle"),
      dataRoot: resolve("data"),
      environment: {},
      port: 4125,
    });
    expect(plan.environment.MTG_TOOL_UPGRADE).toBeUndefined();
  });

  it("starts the selected-store entry with its reviewed arguments when a selection exists", () => {
    const plan = planEngineLaunch({
      selection,
      bundle: resolve("bundle"),
      dataRoot: resolve("data"),
      environment: {},
      port: 4124,
    });
    expect(plan.entry).toBe(resolve("bundle", "apps", "api", "scripts", "catalog-production-server.js"));
    expect(plan.arguments).toEqual([
      selection.checkpoint.path,
      sha,
      selection.backupDirectory,
      selection.mediaDirectory,
      "4124",
    ]);
    expect(plan.environment.MTG_TOOL_FIRST_RUN).toBeUndefined();
    expect(plan.environment.MTG_TOOL_PORT).toBeUndefined();
  });
});

describe("restartOntoSelection", () => {
  it("drains, reads the selection, starts the selected store and reloads in order", async () => {
    const calls: string[] = [];
    await restartOntoSelection({
      drain: async () => {
        calls.push("drain");
        return { timedOut: false, exit: { code: 0 } };
      },
      readSelection: async () => {
        calls.push("read");
        return selection;
      },
      startSelected: async (value) => {
        calls.push("start");
        expect(value).toBe(selection);
        return { origin: "http://127.0.0.1:5100" };
      },
      reload: async (url) => {
        calls.push("reload");
        expect(url).toBe("http://127.0.0.1:5100/");
      },
    });
    expect(calls).toEqual(["drain", "read", "start", "reload"]);
  });

  it("does not switch stores when the first-run server did not stop cleanly", async () => {
    const readSelection = vi.fn(async () => selection);
    const startSelected = vi.fn(async () => ({ origin: "http://127.0.0.1:5101" }));
    const reload = vi.fn(async () => undefined);
    for (const drained of [{ timedOut: true }, { timedOut: false, exit: { code: 1 } }, { timedOut: false }]) {
      await expect(
        restartOntoSelection({ drain: async () => drained, readSelection, startSelected, reload }),
      ).rejects.toThrow(/did not stop cleanly/);
    }
    expect(readSelection).not.toHaveBeenCalled();
    expect(startSelected).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});
