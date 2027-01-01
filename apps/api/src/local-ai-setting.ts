import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type LocalAiSettings, localAiSettingsSchema } from "@mtg-tool/shared";
import { z } from "zod";

const format = "mtg-tool-local-ai-v1";
const recordSchema = localAiSettingsSchema.extend({ format: z.literal(format) });

export const defaultLocalAiSettings: LocalAiSettings = { enabled: false, folder: "", model: null };

export interface LocalAiSetting {
  read(): Promise<LocalAiSettings>;
  write(settings: LocalAiSettings): Promise<void>;
}

export function createLocalAiSetting(path: string): LocalAiSetting {
  return {
    async read() {
      try {
        const { enabled, folder, model } = recordSchema.parse(JSON.parse(await readFile(path, "utf8")));
        return { enabled, folder, model };
      } catch {
        return { ...defaultLocalAiSettings };
      }
    },
    async write(settings) {
      await mkdir(dirname(path), { recursive: true });
      const pending = `${path}.pending`;
      await writeFile(pending, JSON.stringify({ format, ...settings }));
      await rename(pending, path);
    },
  };
}
