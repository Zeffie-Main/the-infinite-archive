// Import-safe authored production fixture. No caller-selected database or provider source.
import assert from "node:assert/strict";
import { readFile, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { commanderRulesProfileArtifactSchema } from "../src/commander-rules-profile-store.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
	readProductionApplicationHandle,
	activateInitialProductionComposition,
	openProductionApplicationStores,
	readProductionRulesDataConfiguration,
} from "./catalog-production-application.js";
import {
	unsealOwnedWindowsDirectory,
	unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";

export async function createCommanderProfileSetupFixture(root: string) {
	const original = openDatabase(
		await createMigrationFixture(root, false, true),
	);
	const backup = join(root, "original.sqlite");
	try {
		await createVerifiedBackup(original, backup);
	} finally {
		original.close();
	}
	const converted = join(root, "converted"),
		destination = join(root, "store");
	await convertVerifiedCatalogBackup({
		verifiedBackupPath: backup,
		destinationDirectory: converted,
	});
	const initial = await initializeProductionCatalogStore({
		conversionDirectory: converted,
		destinationDirectory: destination,
		composition: true,
		commanderFacts: true,
		evidenceLayout: "legacy",
	});
	assert.equal(initial.controlFormat, "composition-facts-v1");
	const checkpoint = join(destination, "initialization.json");
	const handle = await readProductionApplicationHandle(
		checkpoint,
		await sha256File(checkpoint),
	);
	await activateInitialProductionComposition(handle);
	const rows = (
		await readFile(
			new URL(
				"../../../data/fixtures/scryfall-bulk/all-cards.jsonl",
				import.meta.url,
			),
			"utf8",
		)
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const facts = [
		...new Map(
			rows
				.filter(
					(row) =>
						row.oracle_id &&
						!["token", "double_faced_token", "emblem", "art_series"].includes(
							row.layout,
						),
				)
				.map((row) => [row.oracle_id, row]),
		).values(),
	];
	const archivePath = join(root, "oracle.gz"),
		bytes = gzipSync(facts.map((row) => JSON.stringify(row)).join("\n") + "\n");
	await writeFile(archivePath, bytes, { flag: "wx" });
	const configurationPath = join(root, "rules.json");
	await writeFile(
		configurationPath,
		JSON.stringify({
			format: "mtg-tool-rules-data-configuration-v1",
			minimumRecords: 1,
			archive: {
				path: archivePath,
				sha256: await sha256File(archivePath),
				bulkItem: {
					id: "40000000-0000-4000-8000-000000000002",
					type: "oracle_cards",
					name: "Authored Oracle facts",
					updated_at: "2026-10-03T00:00:00Z",
					jsonl_download_uri:
						"https://data.scryfall.io/never-requested-oracle.gz",
					compressed_size: bytes.length,
				},
			},
		}),
		{ flag: "wx" },
	);
	const configuration = await readProductionRulesDataConfiguration(
		configurationPath,
		await sha256File(configurationPath),
		handle,
	);
	const stores = await openProductionApplicationStores(
		handle,
		undefined,
		configuration,
	);
	let catalogSourceSnapshotId: string, factsSourceSnapshotId: string;
	try {
		catalogSourceSnapshotId = (await stores.maintenance.status()).active!
			.snapshotId;
		factsSourceSnapshotId = (await stores.maintenance.refreshRulesData!({}))
			.snapshotId;
	} finally {
		stores.close();
	}
	const artifact = commanderRulesProfileArtifactSchema.parse({
		schemaVersion: 1,
		profileId: "authored-profile-setup-v1",
		format: "commander-paper-multiplayer",
		effectiveDate: "2026-09-25",
		updatePolicy: "new-profile-on-source-change",
		sources: [
			"commander-format-page",
			"rules-index",
			"comprehensive-rules",
			"banned-restricted-list",
		].map((kind, index) => ({
			kind,
			url: `https://rules.example.test/${kind}`,
			retrievedAt: "2026-09-26T00:00:00.000Z",
			declaredEffectiveDate: "2026-09-25",
			contentSha256: String(index + 1).repeat(64),
		})),
		bannedEnglishNames: [facts[0].name],
		conditionalRestrictions: [],
	});
	for (const source of artifact.sources) Object.freeze(source);
	Object.freeze(artifact.sources);
	Object.freeze(artifact.bannedEnglishNames);
	Object.freeze(artifact.conditionalRestrictions);
	Object.freeze(artifact);
	return Object.freeze({
		handle,
		artifact,
		catalogSourceSnapshotId,
		factsSourceSnapshotId,
	});
}

/** Caller verifies that root is its own mkdtemp fixture directory before cleanup. */
export async function removeCommanderProfileSetupFixture(
	root: string,
): Promise<void> {
	async function unseal(path: string): Promise<void> {
		unsealOwnedWindowsDirectory(path);
		for (const entry of await readdir(path, { withFileTypes: true })) {
			const child = join(path, entry.name);
			if (entry.isDirectory()) await unseal(child);
			else unsealOwnedWindowsFile(child);
		}
	}
	await unseal(root);
	await rm(root, { recursive: true, force: true });
}
