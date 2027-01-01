import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditEvaluationDecks } from "../src/catalog-audit.js";
import { refreshScryfallCatalog } from "../src/catalog-refresh.js";
import { openDatabase } from "../src/database.js";
import { migrateDatabase } from "../src/migrations.js";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const localCatalogDirectory = join(projectRoot, ".local", "catalog");
const databasePath = join(localCatalogDirectory, "catalog.sqlite");
const workingDirectory = join(localCatalogDirectory, "ingestion");
const evaluationIndexPath = join(projectRoot, "data", "evaluation-decks", "index.json");

await mkdir(localCatalogDirectory, { recursive: true });
const connection = openDatabase(databasePath);
try {
  migrateDatabase(connection);
  const refresh = await refreshScryfallCatalog({
    main: connection,
    workingDirectory,
  });
  const audit = await auditEvaluationDecks(connection, evaluationIndexPath);
  console.log(
    JSON.stringify(
      {
        databasePath,
        snapshotId: refresh.activation.snapshotId,
        contentSha256: refresh.activation.contentSha256,
        providerUpdatedAt: refresh.bulkItem.updated_at,
        oracleCards: refresh.activation.oracleCards,
        printings: refresh.activation.printings,
        printingImages: refresh.activation.printingImages,
        relatedParts: refresh.activation.relatedParts,
        unresolvedRelatedParts: refresh.activation.unresolvedRelatedParts,
        reusedActiveSnapshot: refresh.activation.reusedActiveSnapshot,
        evaluationDeckAudit: {
          totalNames: audit.totalNames,
          resolved: audit.resolved,
          ambiguous: audit.ambiguous,
          unresolved: audit.unresolved,
          conflicts: audit.conflicts,
          failures: audit.entries.filter(entry => entry.resolution.state !== "resolved"),
        },
      },
      null,
      2,
    ),
  );
  if (audit.ambiguous + audit.unresolved + audit.conflicts > 0) process.exitCode = 1;
} finally {
  connection.close();
}
