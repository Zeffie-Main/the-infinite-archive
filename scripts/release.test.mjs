import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  compareVersions,
  latestTag,
  linuxReleaseFiles,
  parseReleaseArgs,
  parseVersion,
  refusals,
  releaseNotes,
} from "./release.mjs";

test("parseReleaseArgs accepts the version with optional dry-run and linux flags in any order", () => {
  assert.deepEqual(parseReleaseArgs(["1.2.3"]), { versionText: "1.2.3", dryRun: false, linux: undefined });
  assert.deepEqual(parseReleaseArgs(["1.2.3", "--dry-run"]), { versionText: "1.2.3", dryRun: true, linux: undefined });
  assert.deepEqual(parseReleaseArgs(["1.2.3", "--linux", "file.AppImage", "--dry-run"]), {
    versionText: "1.2.3",
    dryRun: true,
    linux: "file.AppImage",
  });
  assert.deepEqual(parseReleaseArgs(["--linux", "file.AppImage", "1.2.3"]), {
    versionText: "1.2.3",
    dryRun: false,
    linux: "file.AppImage",
  });
});

test("parseReleaseArgs refuses unknown, repeated or missing arguments", () => {
  for (const argv of [
    [],
    ["1.2.3", "--unknown"],
    ["1.2.3", "1.2.4"],
    ["1.2.3", "--dry-run", "--dry-run"],
    ["1.2.3", "--linux", "a.AppImage", "--linux", "b.AppImage"],
    ["1.2.3", "--linux"],
    ["1.2.3", "--linux", "--dry-run"],
    ["--dry-run"],
  ])
    assert.throws(
      () => parseReleaseArgs(argv),
      /Usage: pnpm release <x\.y\.z> \[--dry-run\] \[--linux <AppImage>\]/u,
      JSON.stringify(argv),
    );
});

test("linuxReleaseFiles accepts the named AppImage with a matching checksum and lists both files", () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-release-test-"));
  try {
    const file = join(directory, "The-Infinite-Archive-1.2.3-linux-x64.AppImage");
    const bytes = Buffer.from("authored AppImage");
    writeFileSync(file, bytes);
    writeFileSync(
      file + ".sha256",
      createHash("sha256").update(bytes).digest("hex") + "  " + "The-Infinite-Archive-1.2.3-linux-x64.AppImage\n",
    );
    assert.deepEqual(linuxReleaseFiles(file, "1.2.3"), [resolve(file), resolve(file) + ".sha256"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("linuxReleaseFiles refuses a missing file, wrong name, missing checksum or wrong checksum", () => {
  const directory = mkdtempSync(join(tmpdir(), "archive-release-test-"));
  try {
    const file = join(directory, "The-Infinite-Archive-1.2.3-linux-x64.AppImage");
    const bytes = Buffer.from("authored AppImage");
    assert.throws(() => linuxReleaseFiles(file, "1.2.3"), /does not exist/u);
    writeFileSync(file, bytes);
    const wrongName = join(directory, "The-Infinite-Archive-1.2.3.AppImage");
    writeFileSync(wrongName, bytes);
    assert.throws(() => linuxReleaseFiles(wrongName, "1.2.3"), /must be named/u);
    assert.throws(() => linuxReleaseFiles(file, "1.2.3"), /checksum does not exist/u);
    writeFileSync(file + ".sha256", "0".repeat(64) + "\n");
    assert.throws(() => linuxReleaseFiles(file, "1.2.3"), /does not match/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parseVersion accepts only x.y.z with safe integer components", () => {
  assert.deepEqual(parseVersion("0.12.3"), { major: 0, minor: 12, patch: 3 });
  for (const invalid of [undefined, "1.2", "v1.2.3", "1.2.3-beta", "1.2.3\n", "01.2.3", "1.2.9007199254740992"]) {
    assert.throws(() => parseVersion(invalid), /x\.y\.z/u);
  }
});

test("compareVersions orders versions numerically by major, minor, then patch", () => {
  for (const [earlier, later] of [
    ["1.99.99", "2.0.0"],
    ["1.9.99", "1.10.0"],
    ["1.10.1", "1.10.2"],
  ]) {
    assert.equal(compareVersions(parseVersion(earlier), parseVersion(later)), -1);
    assert.equal(compareVersions(parseVersion(later), parseVersion(earlier)), 1);
  }
  assert.equal(compareVersions(parseVersion("1.2.3"), parseVersion("1.2.3")), 0);
});

test("latestTag ignores tags outside the strict version format", () => {
  assert.equal(latestTag(["v1.9.0", "1.90.0", "v2.0.0-beta", "v1.10.0", "v1.1.0", "other"]), "v1.10.0");
  assert.equal(latestTag(["v1", "other"]), undefined);
});

test("releaseNotes takes all sections on the first release and only new headings afterward", () => {
  const current =
    "# Project change log\r\n\r\n## New\r\n\r\nAdded.\r\n\r\n## Existing\r\n\r\nEdited.\r\n\r\n## Another\r\n\r\nMore.\r\n";
  const previous = "# Project change log\n\n## Existing\n\nOriginal.\n\n## Trimmed\n\nOlder.\n";
  assert.equal(releaseNotes(current, previous), "## New\r\n\r\nAdded.\n\n## Another\r\n\r\nMore.");
  assert.equal(releaseNotes(current), "## New\r\n\r\nAdded.\n\n## Existing\r\n\r\nEdited.\n\n## Another\r\n\r\nMore.");
  assert.equal(releaseNotes(current, current), "No new changelog entries.");
});

test("releaseNotes caps long notes at whole sections and points to the changelog", () => {
  const sections = Array.from(
    { length: 200 },
    (_, index) => `## 2026-12-02 — Entry ${index}\r\n\r\n${"x".repeat(1_000)} End of entry ${index}.`,
  );
  const notes = releaseNotes(sections.join("\r\n\r\n"));
  const pointer = "\n\nOlder entries are in docs/CHANGELOG.md.";

  assert.ok(notes.length <= 120_000);
  assert.ok(notes.endsWith(pointer));
  assert.ok(notes.startsWith("## 2026-12-02 — Entry 0\r\n"));
  const kept = notes.slice(0, -pointer.length).split("\n\n");
  assert.deepEqual(kept, sections.slice(0, kept.length));
  assert.ok(notes.length + 2 + sections[kept.length].length > 120_000);
});

const clear = {
  status: "",
  branch: "main",
  head: "tip",
  originHead: "tip",
  tagExists: false,
  version: parseVersion("1.2.3"),
  latest: parseVersion("1.2.2"),
};

for (const [label, override, message] of [
  ["dirty tree", { status: "?? file.txt" }, /clean/u],
  ["wrong branch", { branch: "scratch" }, /branch.*main/u],
  ["behind origin", { head: "older" }, /HEAD.*origin\/main/u],
  ["existing tag", { tagExists: true }, /already exists/u],
  ["older version", { latest: parseVersion("1.2.4") }, /greater/u],
  ["equal version", { latest: parseVersion("1.2.3") }, /greater/u],
]) {
  test("refusals rejects " + label, () => {
    const [reason, ...others] = refusals({ ...clear, ...override });
    assert.match(reason, message);
    assert.deepEqual(others, []);
  });
}

test("refusals accepts an eligible release, including the first release", () => {
  assert.deepEqual(refusals(clear), []);
  assert.deepEqual(refusals({ ...clear, latest: undefined }), []);
});
