import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { originFile, removeOriginFile, writeOriginFile } from "./origin-file.js";

const origin = "http://127.0.0.1:54321";
let dataRoot: string;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "archive-origin-"));
});

afterEach(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});

test("publishes a complete origin record without leaving a temporary file", async () => {
  await writeOriginFile(dataRoot, origin, 123);
  const record = JSON.parse(await readFile(originFile(dataRoot), "utf8"));
  expect(record).toEqual({ format: "archive-app-origin-v1", origin, pid: 123, writtenAt: expect.any(String) });
  expect(new Date(record.writtenAt).toISOString()).toBe(record.writtenAt);
  expect(await readdir(dataRoot)).toEqual(["app-origin.json"]);
});

test("an older origin cannot remove the current record", async () => {
  const newerOrigin = "http://127.0.0.1:54322";
  await writeOriginFile(dataRoot, origin, 123);
  await writeOriginFile(dataRoot, newerOrigin, 123);
  await removeOriginFile(dataRoot, origin);
  expect(JSON.parse(await readFile(originFile(dataRoot), "utf8")).origin).toBe(newerOrigin);
  await removeOriginFile(dataRoot, newerOrigin);
  await expect(readFile(originFile(dataRoot), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

test("removing an absent origin record succeeds", async () => {
  await expect(removeOriginFile(dataRoot, origin)).resolves.toBeUndefined();
});
