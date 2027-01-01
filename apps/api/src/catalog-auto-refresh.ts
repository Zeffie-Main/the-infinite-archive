import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

const recordSchema = z.strictObject({ format: z.literal("mtg-tool-catalog-auto-refresh-v1"), enabled: z.boolean() });

/** The persisted choice to refresh card data in the background at app start. */
export interface CatalogAutoRefreshSetting {
  read(): Promise<boolean>;
  write(enabled: boolean): Promise<void>;
}

/**
 * One small JSON file next to the app's other trusted configuration. A missing
 * file means the default (on); an unreadable one reads as off, so a damaged
 * file never starts a download the user may have declined.
 */
export function createCatalogAutoRefreshSetting(path: string): CatalogAutoRefreshSetting {
  return {
    async read() {
      try {
        return recordSchema.parse(JSON.parse(await readFile(path, "utf8"))).enabled;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    },
    async write(enabled) {
      await mkdir(dirname(path), { recursive: true });
      const pending = `${path}.pending`;
      await writeFile(pending, JSON.stringify({ format: "mtg-tool-catalog-auto-refresh-v1", enabled }));
      await rename(pending, path);
    },
  };
}
