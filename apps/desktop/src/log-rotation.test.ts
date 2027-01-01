import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { rotateLargeLog } from "./log-rotation.js";

let dataRoot: string;
let logFile: string;

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), "archive-log-rotation-"));
  logFile = join(dataRoot, "desktop.log");
});

afterEach(() => {
  rmSync(dataRoot, { recursive: true, force: true });
});

test("a log larger than maxBytes moves to desktop.old.log", () => {
  writeFileSync(logFile, "0123456789");
  rotateLargeLog(logFile, 5);
  expect(readFileSync(join(dataRoot, "desktop.old.log"), "utf8")).toBe("0123456789");
  expect(readdirSync(dataRoot)).toEqual(["desktop.old.log"]);
});

test("an existing desktop.old.log is replaced by the new rotation", () => {
  writeFileSync(join(dataRoot, "desktop.old.log"), "older");
  writeFileSync(logFile, "newer-and-longer");
  rotateLargeLog(logFile, 5);
  expect(readFileSync(join(dataRoot, "desktop.old.log"), "utf8")).toBe("newer-and-longer");
  expect(readdirSync(dataRoot)).toEqual(["desktop.old.log"]);
});

test("a log at or under maxBytes and a missing log are left alone", () => {
  writeFileSync(logFile, "12345");
  rotateLargeLog(logFile, 5);
  expect(readFileSync(logFile, "utf8")).toBe("12345");
  expect(readdirSync(dataRoot)).toEqual(["desktop.log"]);
  expect(() => rotateLargeLog(join(dataRoot, "missing.log"), 5)).not.toThrow();
});
