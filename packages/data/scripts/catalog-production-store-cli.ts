// Explicit destinations and externally pinned publication; never reads the configured private profile.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256File } from "../src/backup.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  readProductionApplicationHandle,
  activateInitialProductionComposition,
  openProductionApplicationStores,
} from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
  restoreProductionCompositionBackupFromBundle,
} from "./catalog-production-composition-backup.js";
import { parseInitializeFlags } from "./catalog-production-store-flags.js";

// Bundles are verified through read-only file URIs; SQLite reads this switch at its first open.
process.env.SQLITE_USE_URI = "1";

const [command, source, pinOrDestination, destinationOrResume, restoreDestination, upgradeDestination, ...extra] = process.argv.slice(2);
const upgradeCommand = command === "upgrade-facts" || command === "upgrade-evidence" || command === "repack-evidence" || command === "upgrade-deck-format" || command === "upgrade-profile-activation" || command === "upgrade-wishlist" || command === "upgrade-binder-presentation" || command === "upgrade-import-index" || command === "upgrade-lot-proxy" || command === "upgrade-deck-entry-category" || command === "upgrade-deck-version-tokens" || command === "upgrade-deck-version-checks" || command === "upgrade-trades";
const usage =
  "Expected: initialize <verified-conversion-directory> <absent-store> [--resume] [--commander-facts] [--empty] | activate|verify <checkpoint.json> <reviewed-sha256> | backup <checkpoint.json> <reviewed-sha256> <absent-destination> | restore <checkpoint.json> <reviewed-sha256> <backup-directory> <absent-destination> | restore-bundle <backup-directory> <reviewed-backup-sha256> <absent-destination> | restore-empty-bundle <backup-directory> <reviewed-backup-sha256> <absent-destination> [--without-rules-profile] | upgrade-facts|upgrade-deck-format|upgrade-profile-activation|upgrade-wishlist|upgrade-binder-presentation|upgrade-import-index|upgrade-lot-proxy|upgrade-deck-entry-category|upgrade-deck-version-tokens|upgrade-deck-version-checks|upgrade-trades <checkpoint.json> <reviewed-sha256> <backup-directory> <reviewed-backup-sha256> <absent-destination> | upgrade-evidence|repack-evidence <checkpoint.json> <reviewed-sha256> <backup-directory> <reviewed-backup-sha256> <absent-destination>";
const initializeFlags =
  command === "initialize" ? [destinationOrResume, restoreDestination, upgradeDestination, ...extra] : [];
assert(
  source && pinOrDestination && (command === "initialize" || (extra.length === 0 && (upgradeCommand || !upgradeDestination))),
  usage,
);
let result: unknown;
if (command === "restore-bundle") {
  assert(!restoreDestination && destinationOrResume, usage);
  await restoreProductionCompositionBackupFromBundle({ backupDirectory: source, backupManifestSha256: pinOrDestination, destinationDirectory: destinationOrResume });
  const checkpoint = join(destinationOrResume, "restoration.json");
  result = { checkpoint, checkpointSha256: await sha256File(checkpoint) };
} else if (command === "restore-empty-bundle") {
  assert(
    destinationOrResume &&
      !destinationOrResume.startsWith("--") &&
      (!restoreDestination || restoreDestination === "--without-rules-profile"),
    usage,
  );
  await restoreProductionCompositionBackupAsEmptyUser({
    backupDirectory: source,
    backupManifestSha256: pinOrDestination,
    destinationDirectory: destinationOrResume,
    withoutRulesProfile: restoreDestination === "--without-rules-profile",
  });
  const checkpoint = join(destinationOrResume, "restoration.json");
  result = { checkpoint, checkpointSha256: await sha256File(checkpoint) };
} else if (command === "initialize") {
  const flags = parseInitializeFlags(initializeFlags);
  await initializeProductionCatalogStore({
    conversionDirectory: source,
    destinationDirectory: pinOrDestination,
    composition: true,
    resume: flags.resume,
    commanderFacts: flags.commanderFacts,
    empty: flags.empty,
  });
  const checkpoint = join(pinOrDestination, "initialization.json");
  result = { checkpoint, checkpointSha256: await sha256File(checkpoint), applicationSelectionChanged: false };
} else {
  const handle = await readProductionApplicationHandle(source, pinOrDestination, {
    requireUserFile: command !== "restore" && !upgradeCommand,
  });
  if (command === "activate") {
    assert(!destinationOrResume && !restoreDestination, usage);
    result = await activateInitialProductionComposition(handle);
  } else if (command === "verify") {
    assert(!destinationOrResume && !restoreDestination, usage);
    const stores = await openProductionApplicationStores(handle);
    try {
      result = await stores.maintenance.status();
    } finally {
      stores.close();
    }
  } else if (command === "backup") {
    assert(destinationOrResume && !restoreDestination, usage);
    const manifest = await createProductionCompositionBackup({ ...handle, destinationDirectory: destinationOrResume });
    result = { format: manifest.format, manifestSha256: await sha256File(join(destinationOrResume, "backup.json")) };
  } else if (upgradeCommand) {
    assert(destinationOrResume && restoreDestination && upgradeDestination, usage);
    await restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: destinationOrResume,
      destinationDirectory: upgradeDestination,
      ...((command === "upgrade-evidence" || command === "repack-evidence")
        ? { compactEvidenceUpgrade: { backupManifestSha256: restoreDestination, repack: command === "repack-evidence" } }
        : command === "upgrade-profile-activation"
          ? { profileActivationUpgrade: { backupManifestSha256: restoreDestination } }
          : command === "upgrade-deck-format"
          ? { deckFormatUpgrade: { backupManifestSha256: restoreDestination } }
          : command === "upgrade-wishlist"
          ? { wishlistUpgrade: { backupManifestSha256: restoreDestination } }
          : command === "upgrade-binder-presentation"
            ? { binderPresentationUpgrade: { backupManifestSha256: restoreDestination } }
            : command === "upgrade-import-index"
              ? { importBatchHashIndexUpgrade: { backupManifestSha256: restoreDestination } }
              : command === "upgrade-lot-proxy"
                ? { inventoryLotProxyUpgrade: { backupManifestSha256: restoreDestination } }
                : command === "upgrade-deck-entry-category"
                  ? { deckEntryCategoryUpgrade: { backupManifestSha256: restoreDestination } }
                  : command === "upgrade-deck-version-tokens"
                    ? { deckVersionTokensUpgrade: { backupManifestSha256: restoreDestination } }
                    : command === "upgrade-deck-version-checks"
                      ? { deckVersionChecksUpgrade: { backupManifestSha256: restoreDestination } }
                      : command === "upgrade-trades"
                        ? { tradesUpgrade: { backupManifestSha256: restoreDestination } }
                        : { commanderFactsUpgrade: { backupManifestSha256: restoreDestination } }),
    });
    const checkpoint = join(upgradeDestination, "restoration.json");
    const publication = JSON.parse(await readFile(checkpoint, "utf8")) as { controlFormat: string };
    result = {
      checkpoint,
      checkpointSha256: await sha256File(checkpoint),
      controlFormat: publication.controlFormat,
    };
  } else {
    assert(command === "restore" && destinationOrResume && restoreDestination, usage);
    await restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: destinationOrResume,
      destinationDirectory: restoreDestination,
    });
    const checkpoint = join(restoreDestination, "restoration.json");
    result = { checkpoint, checkpointSha256: await sha256File(checkpoint) };
  }
}
process.stdout.write(JSON.stringify({ command, result, applicationSelectionChanged: false }) + "\n");
