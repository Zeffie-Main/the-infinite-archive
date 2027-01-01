import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareAppVersions,
  decideVersionRecord,
  readVersionRecord,
  versionRecordFilename,
  versionRecordPath,
  writeVersionRecord,
} from "./version-record.js";

const directories: string[] = [];

async function dataRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "archive-version-record-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("application version comparison", () => {
  it("orders release and prerelease versions with semver precedence", () => {
    expect(compareAppVersions("0.0.0", "0.0.1")).toBe(-1);
    expect(compareAppVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareAppVersions("2.0.0", "1.99.99")).toBe(1);
    expect(compareAppVersions("1.2.3-alpha", "1.2.3")).toBe(-1);
    expect(compareAppVersions("1.2.3-alpha.1", "1.2.3-alpha.2")).toBe(-1);
    expect(compareAppVersions("1.2.3-alpha.10", "1.2.3-alpha.2")).toBe(1);
    expect(compareAppVersions("1.2.3+build.1", "1.2.3+build.2")).toBe(0);
  });

  it("refuses a value that is not a version", () => {
    expect(() => compareAppVersions("1.2", "1.2.3")).toThrow(/Invalid application version/u);
  });
});

describe("app-version.json", () => {
  it("reads a missing record as absent", async () => {
    expect(await readVersionRecord(await dataRoot())).toEqual({ state: "absent" });
  });

  it("treats malformed bytes and shapes as invalid", async () => {
    const root = await dataRoot();
    for (const text of ["not json", "{}", '{"appVersion":1}', '{"appVersion":"1.2"}']) {
      await writeFile(versionRecordPath(root), text);
      const record = await readVersionRecord(root);
      expect(record.state, text).toBe("invalid");
      expect(record, text).toMatchObject({ reason: expect.any(String) });
    }
  });

  it("writes atomically, reads back, and replaces an older record", async () => {
    const root = await dataRoot();
    await writeVersionRecord(root, "0.0.0");
    expect(await readVersionRecord(root)).toEqual({ state: "recorded", appVersion: "0.0.0" });
    expect((await readdir(root)).sort()).toEqual([versionRecordFilename]);
    await writeVersionRecord(root, "0.0.1-beta.2");
    expect(await readVersionRecord(root)).toEqual({ state: "recorded", appVersion: "0.0.1-beta.2" });
  });
});

describe("version record decision", () => {
  it("opens a missing or older record with an upgrade backup", () => {
    expect(decideVersionRecord({ state: "absent" }, "0.0.1")).toEqual({ action: "open", upgrade: true });
    expect(decideVersionRecord({ state: "recorded", appVersion: "0.0.0" }, "0.0.1")).toEqual({
      action: "open",
      upgrade: true,
    });
  });

  it("opens the same version without a backup", () => {
    expect(decideVersionRecord({ state: "recorded", appVersion: "0.0.1" }, "0.0.1")).toEqual({
      action: "open",
      upgrade: false,
    });
  });

  it("refuses a newer record and names the backup rollback", () => {
    const decision = decideVersionRecord({ state: "recorded", appVersion: "0.0.2" }, "0.0.1");
    expect(decision.action).toBe("refuse");
    expect(decision).toMatchObject({
      message: expect.stringMatching(/newer.*restore the pre-update backup and remove app-version.json/u),
    });
  });

  it("refuses an unreadable record rather than guessing", () => {
    expect(decideVersionRecord({ state: "invalid", reason: "the file is not valid JSON" }, "0.0.1")).toMatchObject({
      action: "refuse",
      message: expect.stringMatching(/could not be read.*pre-update backup/u),
    });
  });
});
