import { randomUUID } from "node:crypto";
import { mkdir, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { safeErrorMessage } from "./routes/shared.js";

const FILE_ERROR = /\b(ENOENT|EPERM|EACCES|EROFS): [^']*(?:'(?:.+' -> ')?(.+?)')?\.?$/su;

/** `safeErrorMessage`, with a missing or refused path in plain words instead of the system's error text. */
export function plainFolderError(error: unknown): string {
  if (!(error instanceof Error)) return safeErrorMessage(error);
  const message = error.message.trim().replace(FILE_ERROR, (_match, code: string, path = "a needed file") => {
    return code === "ENOENT" ? `${path} is missing.` : `This app is not allowed to use ${path}.`;
  });
  return safeErrorMessage(new Error(message));
}

/** True only when the folder is known to be gone; an unreadable folder is left to the caller's own checks. */
export async function isFolderMissing(folder: string): Promise<boolean> {
  try {
    await stat(folder);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Refuses a folder the app cannot write to, by making and removing one empty folder inside it. */
export async function assertFolderWritable(folder: string): Promise<void> {
  const probe = join(folder, `.infinite-archive-write-check-${randomUUID()}`);
  try {
    await mkdir(probe);
    await rmdir(probe);
  } catch (error) {
    if (!["EPERM", "EACCES", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    throw new Error(`The backup folder ${folder} is read-only for this app. Nothing was saved; choose another folder.`);
  }
}
