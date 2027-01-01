import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function originFile(dataRoot: string): string {
  return join(dataRoot, "app-origin.json");
}

export async function writeOriginFile(dataRoot: string, origin: string, pid: number): Promise<void> {
  await mkdir(dataRoot, { recursive: true });
  const temporary = join(dataRoot, `.app-origin.${pid}.${randomUUID()}.tmp`);
  const record = { format: "archive-app-origin-v1", origin, pid, writtenAt: new Date().toISOString() };
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, originFile(dataRoot));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function removeOriginFile(dataRoot: string, origin: string): Promise<void> {
  const file = originFile(dataRoot);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let record: { origin?: unknown } | null;
  try {
    record = JSON.parse(text);
  } catch {
    return;
  }
  if (record?.origin === origin) await rm(file, { force: true });
}
