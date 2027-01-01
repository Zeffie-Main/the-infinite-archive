// Explicit destinations only; never reads a configured application profile.
import assert from "node:assert/strict";
import { convertVerifiedCatalogBackup, verifyProductionConversion, restoreProductionConversion } from "./catalog-production-conversion.js";

const [command, source, destination, flag, ...extra] = process.argv.slice(2);
const usage = "Expected: convert <verified-backup.sqlite> <new-directory> [--resume] | verify <package-directory> | restore <package-directory> <new-directory>";
assert(extra.length === 0 && source, usage);
let result;
if (command === "convert") {
  assert(destination && (!flag || flag === "--resume"), usage);
  result = await convertVerifiedCatalogBackup({ verifiedBackupPath: source, destinationDirectory: destination, resume: flag === "--resume" });
} else if (command === "verify") {
  assert(!destination && !flag, usage); result = await verifyProductionConversion(source);
} else {
  assert(command === "restore" && destination && !flag, usage); result = await restoreProductionConversion(source, destination);
}
process.stdout.write(`${JSON.stringify({ outcome: command, format: result.format, inputSha256: result.input.databaseSha256,
  publication: result.publication, applicationSelectionChanged: false })}\n`);
