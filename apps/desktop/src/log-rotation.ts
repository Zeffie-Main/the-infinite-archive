import { renameSync, statSync } from "node:fs";

/** Keeps the desktop log bounded: a log over maxBytes at start becomes `<name>.old.log`, replacing an older one (#1825). */
export function rotateLargeLog(file: string, maxBytes: number): void {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return; // No log yet.
  }
  if (size > maxBytes) renameSync(file, file.replace(/\.log$/, ".old.log"));
}
