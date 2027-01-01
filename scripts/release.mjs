import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const manifests = ["package.json", "apps/desktop/package.json"];
const changelog = "docs/CHANGELOG.md";
const maxNotesLength = 120_000;
const usage = "Usage: pnpm release <x.y.z> [--dry-run] [--linux <AppImage>]";

export function parseReleaseArgs(argv) {
  let versionText;
  let dryRun = false;
  let linux;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      assert(!dryRun, usage);
      dryRun = true;
    } else if (arg === "--linux") {
      assert(linux === undefined, usage);
      const value = argv[++index];
      assert(value !== undefined && value !== "" && !value.startsWith("--"), usage);
      linux = value;
    } else {
      assert(versionText === undefined && !arg.startsWith("-"), usage);
      versionText = arg;
    }
  }
  assert(versionText !== undefined, usage);
  return { versionText, dryRun, linux };
}

export function linuxReleaseFiles(linuxPath, versionText) {
  const file = resolve(linuxPath);
  assert(existsSync(file), `Linux file does not exist: ${file}`);
  const expectedName = `The-Infinite-Archive-${versionText}-linux-x64.AppImage`;
  assert.equal(basename(file), expectedName, `Linux file must be named ${expectedName}`);
  const checksum = file + ".sha256";
  assert(existsSync(checksum), `Linux checksum does not exist: ${checksum}`);
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  const recorded = readFileSync(checksum, "utf8").trim().split(/\s+/u)[0];
  assert.equal(recorded, digest, "Linux file SHA-256 does not match its checksum file");
  return [file, checksum];
}

export function parseVersion(text) {
  const match = typeof text === "string" && versionPattern.exec(text);
  const [major, minor, patch] = match ? match.slice(1).map(Number) : [];
  if (!match || match[0] !== text || ![major, minor, patch].every(Number.isSafeInteger)) {
    throw new Error("Expected a version in x.y.z form with safe integer components.");
  }
  return { major, minor, patch };
}

export function compareVersions(a, b) {
  for (const part of ["major", "minor", "patch"]) {
    if (a[part] < b[part]) return -1;
    if (a[part] > b[part]) return 1;
  }
  return 0;
}

export function latestTag(tags) {
  let latest;
  let highest;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    let version;
    try {
      version = parseVersion(tag.slice(1));
    } catch {
      continue;
    }
    if (!highest || compareVersions(version, highest) > 0) {
      highest = version;
      latest = tag;
    }
  }
  return latest;
}

export function releaseNotes(currentChangelog, previousChangelog) {
  const previousHeadings = new Set(previousChangelog?.match(/^## [^\r\n]*/gmu));
  const sections = currentChangelog
    .split(/(?=^## )/mu)
    .filter((section) => section.startsWith("## ") && !previousHeadings.has(section.split(/\r?\n/u, 1)[0]));
  const olderEntries = "\n\nOlder entries are in docs/CHANGELOG.md.";
  let notes = "";
  for (const section of sections) {
    const entry = section.trimEnd();
    const separator = notes ? "\n\n" : "";
    if (notes.length + separator.length + entry.length + olderEntries.length > maxNotesLength) {
      return notes + olderEntries;
    }
    notes += separator + entry;
  }
  return notes || "No new changelog entries.";
}

export function refusals({ status, branch, head, originHead, tagExists, version, latest }) {
  const messages = [];
  if (status.trim()) messages.push("The working tree must be clean.");
  if (branch !== "main") messages.push("The current branch must be main.");
  if (head !== originHead) messages.push("HEAD must equal origin/main.");
  if (tagExists) messages.push("The release tag already exists.");
  if (latest && compareVersions(version, latest) <= 0) {
    messages.push("The release version must be greater than the latest version tag.");
  }
  return messages;
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
}

function run(command, args, env = process.env) {
  execFileSync(command, args, { cwd: root, stdio: "inherit", env });
}

function setManifestVersion(manifest, version) {
  const path = join(root, manifest);
  const text = readFileSync(path, "utf8");
  const pattern = /^(\s*"version"\s*:\s*)"[^"\r\n]*"/mu;
  assert.match(text, pattern, "Missing version in " + manifest);
  writeFileSync(
    path,
    text.replace(pattern, (_, prefix) => prefix + JSON.stringify(version)),
  );
}

function printCommand(command, args) {
  // Single-quote paths for PowerShell, including any embedded apostrophe.
  console.log(
    [command, ...args.map((arg) => (/^[\w.-]+$/u.test(arg) ? arg : "'" + arg.replaceAll("'", "''") + "'"))].join(" "),
  );
}

function main() {
  const { versionText, dryRun, linux } = parseReleaseArgs(process.argv.slice(2));
  const version = parseVersion(versionText);
  const linuxFiles = linux ? linuxReleaseFiles(linux, versionText) : null;
  const tag = "v" + versionText;

  run("git", ["fetch", "origin", "main", "--tags"]);
  const head = git("rev-parse", "HEAD");
  const tags = git("tag", "--list").split(/\r?\n/u);
  const previous = latestTag(tags);
  const messages = refusals({
    status: git("status", "--porcelain"),
    branch: git("branch", "--show-current"),
    head,
    originHead: git("rev-parse", "origin/main"),
    tagExists: tags.includes(tag),
    version,
    latest: previous && parseVersion(previous.slice(1)),
  });
  if (messages.length) {
    for (const message of messages) console.error(message);
    process.exitCode = 1;
    return;
  }
  if (!linuxFiles)
    console.log("No Linux file given: publish it with --linux <AppImage>, or the release covers Windows only.");

  const notes = releaseNotes(
    readFileSync(join(root, changelog), "utf8"),
    previous && git("show", previous + ":" + changelog),
  );
  const notesDir = mkdtempSync(join(tmpdir(), "archive-release-"));
  let committed = false;
  let tagged = false;
  let pushStarted = false;
  try {
    for (const manifest of manifests) setManifestVersion(manifest, versionText);
    run("git", ["commit", "-am", "Release " + tag]);
    committed = true;
    run("git", ["tag", tag]);
    tagged = true;

    const installerEnv = { ...process.env };
    delete installerEnv.MTG_INSTALLER_VERSION;
    run(process.execPath, ["apps/desktop/scripts/build-installer.mjs"], installerEnv);
    const installer = JSON.parse(readFileSync(join(root, ".local", "installer", "latest.json"), "utf8"));
    const exe = installer.path;
    const name = basename(exe);
    assert.equal(installer.version, versionText, "Installer receipt has the wrong version");
    assert.equal(name, "The-Infinite-Archive-Setup-" + versionText + ".exe", "Unexpected installer name");
    assert.match(installer.sha256, /^[a-f0-9]{64}$/u, "Missing installer SHA-256");
    const checksum = exe + ".sha256";
    writeFileSync(checksum, installer.sha256 + "  " + name + "\n");

    const notesPath = join(notesDir, "notes.md");
    writeFileSync(notesPath, notes + "\n");
    const push = ["push", "origin", "main", tag];
    const publish = [
      "release",
      "create",
      tag,
      exe,
      checksum,
      ...(linuxFiles ?? []),
      "--title",
      tag,
      "--notes-file",
      notesPath,
    ];
    if (dryRun) {
      printCommand("git", push);
      printCommand("gh", publish);
    } else {
      pushStarted = true;
      run("git", push);
      run("gh", publish);
    }
  } finally {
    try {
      if (!pushStarted) {
        if (tagged) run("git", ["tag", "-d", tag]);
        if (committed) run("git", ["reset", "--keep", head]);
        else run("git", ["restore", "--source", head, "--staged", "--worktree", "--", ...manifests]);
      }
    } finally {
      rmSync(notesDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
