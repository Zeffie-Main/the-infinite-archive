import assert from "node:assert/strict";
import { mkdtemp, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { CatalogFixtureTasks } from "./catalog-fixture-tasks.js";

it("drains genuine SQLite work after an injected runner timeout before cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "mtg-fixture-drain-"));
  const path = join(root, "fixture.sqlite");
  const database = new Database(path);
  database.exec("CREATE TABLE authored(id INTEGER PRIMARY KEY); BEGIN; INSERT INTO authored VALUES(1)");
  const tasks = new CatalogFixtureTasks();
  let finish!: () => void;
  const nativeWork = tasks.run(async () => {
    try { await new Promise<void>(done => { finish = done; }); }
    finally { database.exec("ROLLBACK"); database.close(); }
  });
  // Attach immediately: the real test runner's await may already have timed out.
  const nativeSettled = expect(nativeWork).rejects.toThrow("Fixture tasks stopped");
  try {
    await expect(Promise.race([nativeWork, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Injected runner timeout")), 1))])).rejects.toThrow("Injected runner timeout");
    const drain = tasks.stopAndDrain();
    expect(database.open).toBe(true);
    await access(path);
    finish(); await drain; await nativeSettled;
    expect(database.open).toBe(false);
    const verify = new Database(path, { fileMustExist: true });
    try { expect(verify.prepare("SELECT * FROM authored").all()).toEqual([]); } finally { verify.close(); }
  } finally {
    finish(); await tasks.stopAndDrain();
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert(basename(root).startsWith("mtg-fixture-drain-"));
    await rm(root, { recursive: true });
  }
});

it("refuses more work and retains an unresolved fixture instead of masking a locked file", async () => {
  const root = await mkdtemp(join(tmpdir(), "mtg-fixture-drain-"));
  const path = join(root, "fixture.sqlite"), database = new Database(path);
  const tasks = new CatalogFixtureTasks(); let finish!: () => void; let called = false;
  const work = tasks.run(async () => { try { await new Promise<void>(done => { finish = done; }); } finally { database.close(); } });
  const settled = expect(work).rejects.toThrow("Fixture tasks stopped");
  try {
    await expect(tasks.stopAndDrain(10)).rejects.toThrow("retain the owned fixture");
    await expect(tasks.run(() => { called = true; })).rejects.toThrow("Fixture tasks stopped");
    expect(called).toBe(false); expect(database.open).toBe(true); await access(path);
  } finally {
    finish(); await tasks.stopAndDrain(); await settled;
    assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert(basename(root).startsWith("mtg-fixture-drain-"));
    await rm(root, { recursive: true });
  }
});

it("does not swallow the original operation failure", async () => {
  const tasks = new CatalogFixtureTasks();
  await expect(tasks.run(() => { throw new Error("Original fixture failure"); })).rejects.toThrow("Original fixture failure");
  await tasks.stopAndDrain();
  await expect(tasks.stopAndDrain(0)).rejects.toThrow("Positive fixture drain deadline");
});
