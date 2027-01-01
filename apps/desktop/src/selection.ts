import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

const sha256 = /^[a-f0-9]{64}$/u;

interface PinnedInput {
  path: string;
  sha256: string;
}

export interface ApplicationSelection {
  checkpoint: PinnedInput;
  backupDirectory: string;
  mediaDirectory: string;
  refreshConfiguration?: PinnedInput;
  rulesConfiguration?: PinnedInput;
}

function pinned(value: unknown, name: string): PinnedInput {
  assert(value && typeof value === "object", `${name} must be a pinned file`);
  const input = value as { path?: unknown; sha256?: unknown };
  assert(typeof input.path === "string" && isAbsolute(input.path), `${name} path must be absolute`);
  assert(typeof input.sha256 === "string" && sha256.test(input.sha256), `${name} sha256 is invalid`);
  return { path: input.path, sha256: input.sha256 };
}

/**
 * Reads the reviewed selection. The production server re-validates the store
 * and every hash; this only refuses a shape the server cannot launch.
 */
export function parseSelection(value: unknown): ApplicationSelection {
  assert(value && typeof value === "object", "Application selection must be an object");
  const selection = value as Record<string, unknown>;
  assert.equal(selection.format, "mtg-tool-application-selection-v1", "Unsupported application selection");
  const checkpoint = pinned(selection.checkpoint, "checkpoint");
  assert(
    typeof selection.backupDirectory === "string" && isAbsolute(selection.backupDirectory),
    "backupDirectory must be absolute",
  );
  assert(
    typeof selection.mediaDirectory === "string" && isAbsolute(selection.mediaDirectory),
    "mediaDirectory must be absolute",
  );
  const optional = (name: "refreshConfiguration" | "rulesConfiguration") =>
    selection[name] === undefined ? undefined : pinned(selection[name], name);
  const refreshConfiguration = optional("refreshConfiguration");
  const rulesConfiguration = optional("rulesConfiguration");
  return {
    checkpoint,
    backupDirectory: selection.backupDirectory,
    mediaDirectory: selection.mediaDirectory,
    ...(refreshConfiguration ? { refreshConfiguration } : {}),
    ...(rulesConfiguration ? { rulesConfiguration } : {}),
  };
}

export async function readSelection(path: string): Promise<ApplicationSelection> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`The application selection could not be read (${code}): ${path}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`The application selection is not valid JSON: ${path}`, { cause: error });
  }
  return parseSelection(parsed);
}

/** An absent selection starts first run; any other read failure stays an error. */
export async function readSelectionIfPresent(path: string): Promise<ApplicationSelection | undefined> {
  try {
    return await readSelection(path);
  } catch (error) {
    if ((error as { cause?: NodeJS.ErrnoException }).cause?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Exact argument order of apps/api/scripts/catalog-production-server.ts, using the bundled .js entry. */
export function sidecarArguments(selection: ApplicationSelection, port: number): string[] {
  const args = [
    selection.checkpoint.path,
    selection.checkpoint.sha256,
    selection.backupDirectory,
    selection.mediaDirectory,
    String(port),
  ];
  if (selection.refreshConfiguration)
    args.push(selection.refreshConfiguration.path, selection.refreshConfiguration.sha256);
  else if (selection.rulesConfiguration) args.push("-", "-");
  if (selection.rulesConfiguration) args.push(selection.rulesConfiguration.path, selection.rulesConfiguration.sha256);
  return args;
}
