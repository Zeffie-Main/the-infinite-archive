import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const versionRecordFilename = "app-version.json";

const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export type VersionRecordRead =
  | { state: "absent" }
  | { state: "recorded"; appVersion: string }
  | { state: "invalid"; reason: string };

export type VersionDecision = { action: "refuse"; message: string } | { action: "open"; upgrade: boolean };

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[];
}

function parseVersion(version: string): ParsedVersion | undefined {
  const match = semverPattern.exec(version);
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  };
}

export function versionRecordPath(dataRoot: string): string {
  return join(dataRoot, versionRecordFilename);
}

/** Semver precedence, ignoring build metadata; equal prerelease identifiers tie. */
export function compareAppVersions(left: string, right: string): -1 | 0 | 1 {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a) throw new Error(`Invalid application version: ${left}`);
  if (!b) throw new Error(`Invalid application version: ${right}`);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index]! < b.core[index]! ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/u.test(leftPart);
    const rightNumeric = /^\d+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) < Number(rightPart) ? -1 : 1;
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

export async function readVersionRecord(dataRoot: string): Promise<VersionRecordRead> {
  let text: string;
  try {
    text = await readFile(versionRecordPath(dataRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    return { state: "invalid", reason: error instanceof Error ? error.message : String(error) };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid", reason: "the file is not valid JSON" };
  }
  const appVersion = value && typeof value === "object" ? (value as { appVersion?: unknown }).appVersion : undefined;
  if (typeof appVersion !== "string" || !parseVersion(appVersion)) {
    return { state: "invalid", reason: "appVersion is missing or not a version" };
  }
  return { state: "recorded", appVersion };
}

/** Write through a same-folder temporary file so a crash never leaves a partial record. */
export async function writeVersionRecord(dataRoot: string, appVersion: string): Promise<void> {
  if (!parseVersion(appVersion)) throw new Error(`Invalid application version: ${appVersion}`);
  await mkdir(dataRoot, { recursive: true });
  const temporary = join(dataRoot, `.app-version.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ appVersion })}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, versionRecordPath(dataRoot));
  } finally {
    await rm(temporary, { force: true });
  }
}

export function decideVersionRecord(record: VersionRecordRead, runningVersion: string): VersionDecision {
  if (!parseVersion(runningVersion)) throw new Error(`Invalid application version: ${runningVersion}`);
  if (record.state === "absent") return { action: "open", upgrade: true };
  if (record.state === "invalid") {
    return {
      action: "refuse",
      message:
        `The data folder's ${versionRecordFilename} could not be read (${record.reason}). ` +
        "This version did not open your data. Restore the pre-update backup, or fix or remove that file.",
    };
  }
  const compared = compareAppVersions(record.appVersion, runningVersion);
  if (compared > 0) {
    return {
      action: "refuse",
      message:
        `This data was last opened by The Infinite Archive ${record.appVersion}, which is newer than this version (${runningVersion}). ` +
        `Install The Infinite Archive ${record.appVersion}, or restore the pre-update backup and remove ${versionRecordFilename}. This version did not open your data.`,
    };
  }
  return { action: "open", upgrade: compared < 0 };
}
