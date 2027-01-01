import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogFileGuard } from "./catalog-file-guard.js";
import { openPosixGuard } from "./catalog-file-guard-posix.js";

const injected = vi.hoisted(() => ({
  lstat: undefined as undefined | ((path: string, options?: unknown) => unknown),
  originalLstat: undefined as undefined | ((path: string, options?: unknown) => unknown),
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  injected.originalLstat = original.lstatSync as unknown as (path: string, options?: unknown) => unknown;
  return {
    ...original,
    lstatSync: ((path: string, options?: unknown) => {
      if (injected.lstat) return injected.lstat(path, options);
      return injected.originalLstat!(path, options);
    }) as unknown as typeof original.lstatSync,
  };
});

const roots: string[] = [];
const guards: CatalogFileGuard[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "t3-guard-posix-"));
  roots.push(root);
  const directory = join(root, "catalog");
  mkdirSync(directory);
  const path = join(directory, "catalog.cards");
  writeFileSync(path, "original");
  return { root, directory, path };
}
function guard(path: string) {
  const handle = openPosixGuard(path);
  guards.push(handle);
  return handle;
}
afterEach(() => {
  injected.lstat = undefined;
  for (const handle of guards.splice(0)) handle.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("POSIX catalog file guard", () => {
  it("holds an untouched file and closes twice safely", () => {
    const { path } = fixture();
    const handle = guard(path);
    expect(handle.identity).toMatch(/^\d+:\d+$/u);
    handle.assertHeld();
    handle.close();
    handle.close();
    expect(() => handle.assertHeld()).toThrow("Catalog guard has been released");
  });

  it("notices append, truncate and changed times", () => {
    for (const mutate of [
      (path: string) => appendFileSync(path, "x"),
      (path: string) => writeFileSync(path, "cut"),
      (path: string) => utimesSync(path, new Date(), new Date(Date.now() + 60_000)),
    ]) {
      const { path } = fixture();
      const handle = guard(path);
      mutate(path);
      expect(() => handle.assertHeld()).toThrow("Guarded catalog identity changed");
    }
  });

  it("notices a replacement at the same path", () => {
    const { path } = fixture();
    const handle = guard(path);
    renameSync(path, `${path}.away`);
    writeFileSync(path, "replacement");
    expect(() => handle.assertHeld()).toThrow("Guarded catalog identity changed");
  });

  it("notices a deleted file", () => {
    const { path } = fixture();
    const handle = guard(path);
    rmSync(path);
    expect(() => handle.assertHeld()).toThrow("Guarded catalog identity changed");
  });

  it("notices a renamed and recreated parent folder", () => {
    const { directory, path } = fixture();
    const handle = guard(path);
    const passthrough = (p: string, options?: unknown) => injected.originalLstat!(p, options);
    if (process.platform === "win32") {
      // Windows blocks renaming a folder that still contains an open file, so inject the replaced parent stat.
      injected.lstat = (p, options) => {
        if (p !== directory) return passthrough(p, options);
        throw Object.assign(new Error("missing parent"), { code: "ENOENT" });
      };
    } else renameSync(directory, `${directory}.moved`);
    expect(() => handle.assertHeld()).toThrow("Guarded catalog identity changed");
    if (process.platform === "win32") {
      injected.lstat = (p, options) =>
        p === directory ? { isDirectory: () => true, dev: -1n, ino: -1n } : passthrough(p, options);
    } else {
      mkdirSync(directory);
      writeFileSync(path, "recreated");
    }
    expect(() => handle.assertHeld()).toThrow("Guarded catalog identity changed");
  });

  it("refuses a hard link at open", () => {
    const { path } = fixture();
    linkSync(path, `${path}.link`);
    expect(() => openPosixGuard(path)).toThrow(/unlinked/u);
  });
});
