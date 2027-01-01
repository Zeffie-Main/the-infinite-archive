import { mkdtemp, readdir, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupPriceHistoryPath, createVerifiedBackup, restoreVerifiedBackup } from "./backup.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { capturePriceHistory, openPriceHistory, PRICE_HISTORY_FILENAME, readPrintingPriceTrend } from "./price-history.js";

const PRINTING = "00000000-0000-4000-8000-00000000000a";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function setup(withHistory: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-ph-backup-"));
  directories.push(directory);
  const main = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(main);
  if (withHistory) {
    const history = openPriceHistory(join(directory, PRICE_HISTORY_FILENAME));
    capturePriceHistory(history, {
      day: "2026-10-01", capturedAt: "2026-10-01T06:00:00Z", sourceSnapshotId: null,
      observations: [{ printingId: PRINTING, finish: "nonfoil", currency: "USD", amount: "2.50" }],
    });
    history.close();
  }
  return { directory, main };
}

describe("price history in the verified backup set", () => {
  it("backs up and restores the history together with the database", async () => {
    const { directory, main } = await setup(true);
    try {
      const backupPath = join(directory, "set", "backup.sqlite");
      const { manifest } = await createVerifiedBackup(main, backupPath);
      expect(manifest.priceHistory).toMatchObject({ captureDays: 1 });
      expect((await readdir(join(directory, "set"))).sort()).toEqual([
        "backup.sqlite", "backup.sqlite.manifest.json", `backup.sqlite.${PRICE_HISTORY_FILENAME}`,
      ]);
      await restoreVerifiedBackup(backupPath, join(directory, "restored", "main.sqlite"));
      const restored = openPriceHistory(join(directory, "restored", PRICE_HISTORY_FILENAME), { readonly: true });
      expect(readPrintingPriceTrend(restored, { printingId: PRINTING, finish: "nonfoil", currency: "USD" }).points)
        .toEqual([{ day: "2026-10-01", amount: "2.50" }]);
      restored.close();
    } finally {
      main.close();
    }
  });

  it("refuses a tampered sidecar and leaves no restored files", async () => {
    const { directory, main } = await setup(true);
    try {
      const backupPath = join(directory, "set", "backup.sqlite");
      await createVerifiedBackup(main, backupPath);
      await appendFile(backupPriceHistoryPath(backupPath), "x");
      await expect(restoreVerifiedBackup(backupPath, join(directory, "restored", "main.sqlite"))).rejects.toThrow(/price history/i);
      await expect(readdir(join(directory, "restored"))).rejects.toThrow();
    } finally {
      main.close();
    }
  });

  it("writes no sidecar when there is no history yet", async () => {
    const { directory, main } = await setup(false);
    try {
      const backupPath = join(directory, "set", "backup.sqlite");
      const { manifest } = await createVerifiedBackup(main, backupPath);
      expect(manifest.priceHistory).toBeUndefined();
      expect(await readdir(join(directory, "set"))).toHaveLength(2);
    } finally {
      main.close();
    }
  });
});
