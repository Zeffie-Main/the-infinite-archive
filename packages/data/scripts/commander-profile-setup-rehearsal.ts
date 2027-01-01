// Offline authored production proof; no user path or provider fetch accepted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseConnection } from "../src/database.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import {
	readCatalogReferenceToken,
	catalogSchemaSha256,
} from "../src/catalog-reference-control.js";
import {
	CommanderProfileSetupError,
	readCommanderProfileSetupStatus,
	reviewCommanderProfileSetup,
	prepareCommanderProfileSetupUserWrite,
} from "../src/commander-profile-setup.js";
import {
	createCommanderProfileSetupFixture,
	removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";
import {
	openProductionApplicationStores,
	readProductionApplicationHandle,
} from "./catalog-production-application.js";
import {
	createProductionCompositionBackup,
	restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { sha256File } from "../src/backup.js";
import { installedCommanderRulesProfileSchema } from "../src/commander-rules-profile-store.js";

assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(
	new URL(
		"../../../.local/commander-profile-setup-rehearsal/",
		import.meta.url,
	),
);
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
	const fixture = await createCommanderProfileSetupFixture(root);
	const stores = await openProductionApplicationStores(fixture.handle);
	const input = {
		artifact: fixture.artifact,
		catalogSourceSnapshotId: fixture.catalogSourceSnapshotId,
		factsSourceSnapshotId: fixture.factsSourceSnapshotId,
	};
	const snapshot = (connection: DatabaseConnection) => {
		const tables = connection.sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all() as { name: string }[];
		return {
			tables: tables.map(({ name }) =>
				catalogTableDigest(connection.sqlite, name),
			),
			token: readCatalogReferenceToken(connection.sqlite),
			schema: catalogSchemaSha256(connection.sqlite),
		};
	};
	const takeSnapshot = async () => {
		const lease = await stores.reader.acquire();
		try {
			return snapshot(lease.connection);
		} finally {
			lease.release();
		}
	};
	const typed = (code: string) => (error: unknown) =>
		error instanceof CommanderProfileSetupError && error.code === code;
	try {
		const before = await takeSnapshot();
		{
			const lease = await stores.reader.acquire();
			try {
				const status = readCommanderProfileSetupStatus(lease.connection, {
					artifact: input.artifact,
					catalogSourceSnapshotId: input.catalogSourceSnapshotId,
				});
				assert.equal(status.ready, true);
				assert.equal(status.expectedProfileHead, null);
				assert.equal(status.factsSourceSnapshotId, input.factsSourceSnapshotId);
				const missing = readCommanderProfileSetupStatus(lease.connection, {
					artifact: undefined,
					catalogSourceSnapshotId: input.catalogSourceSnapshotId,
				});
				assert.equal(missing.reason, "candidate-unavailable");
				assert.equal(missing.installed, null);
				assert.equal(
					readCommanderProfileSetupStatus(lease.connection, {
						artifact: {},
						catalogSourceSnapshotId: input.catalogSourceSnapshotId,
					}).reason,
					"candidate-invalid",
				);
				for (const invalid of [
					{ ...input, extra: true },
					{ ...input, factsSourceSnapshotId: undefined },
					{ ...input, catalogSourceSnapshotId: "invalid" },
					{ ...input, artifact: {} },
				]) {
					assert.throws(
						() => reviewCommanderProfileSetup(lease.connection, invalid),
						typed("malformed-input"),
					);
				}
				assert.throws(
					() =>
						reviewCommanderProfileSetup(lease.connection, {
							...input,
							factsSourceSnapshotId: null,
						}),
					typed("review-stale"),
				);
				assert.throws(
					() =>
						reviewCommanderProfileSetup(lease.connection, {
							...input,
							artifact: {
								...input.artifact,
								bannedEnglishNames: ["Missing Authored Exact Name"],
							},
						}),
					typed("resolution-unavailable"),
				);
				const review = reviewCommanderProfileSetup(lease.connection, input);
				assert(Object.isFrozen(review));
				assert(Object.isFrozen(review.artifact.sources));
				assert(Object.isFrozen(review.installed.bannedCards));
				const applyInput = {
					...input,
					artifactSha256: review.artifactSha256,
					fingerprint: review.fingerprint,
					expectedProfileHead: review.expectedProfileHead,
				};
				assert.throws(
					() =>
						prepareCommanderProfileSetupUserWrite(lease.connection, {
							...applyInput,
							fingerprint: "0".repeat(64),
						}),
					typed("review-stale"),
				);
				assert.throws(
					() =>
						prepareCommanderProfileSetupUserWrite(lease.connection, {
							...applyInput,
							artifactSha256: "0".repeat(64),
						}),
					typed("review-stale"),
				);
				assert.throws(
					() =>
						prepareCommanderProfileSetupUserWrite(lease.connection, {
							...applyInput,
							artifact: { ...input.artifact, profileId: "changed-artifact" },
						}),
					typed("review-stale"),
				);
				const prepared = prepareCommanderProfileSetupUserWrite(
					lease.connection,
					applyInput,
				);
				assert(Object.isFrozen(prepared));
				assert(Object.isFrozen(prepared.apply));
				assert(Object.isFrozen(prepared.registry));
				assert(Object.isFrozen(prepared.registry.sources));

				// Real late failure: TEMP trigger lives on the actual controlled writer,
				// sees inserted profile metadata, and throws before the head is published.
				let fired = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							user.sqlite.function("profile_setup_fault_probe", () => {
								fired = true;
								throw new Error("authored profile interruption");
							});
							user.sqlite.exec(`CREATE TEMP TRIGGER profile_setup_late_fault BEFORE INSERT ON main.commander_rules_profile_heads
            WHEN EXISTS (SELECT 1 FROM main.commander_rules_profiles WHERE profile_id='authored-profile-setup-v1')
            BEGIN SELECT profile_setup_fault_probe(); END;`);
							try {
								return prepared.apply(user);
							} finally {
								user.sqlite.exec(
									"DROP TRIGGER IF EXISTS profile_setup_late_fault",
								);
							}
						},
					}),
					/authored profile interruption/u,
				);
				assert.equal(fired, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// A valid initial install earlier in the very same guarded transaction
				// invalidates the initial-only reviewed plan and rolls back both writes.
				let headReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							prepared.apply(user);
							headReached = true;
							return prepared.apply(user);
						},
					}),
					typed("active-profile-head"),
				);
				assert.equal(headReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// A candidate history collision with no head must not reactivate history.
				let collisionReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							prepared.apply(user);
							user.sqlite.exec("DELETE FROM commander_rules_profile_heads");
							collisionReached = true;
							return prepared.apply(user);
						},
					}),
					typed("candidate-id-collision"),
				);
				assert.equal(collisionReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// A raw malformed stored head fails closed even when the trusted candidate
				// is absent. The fixture row remains referentially valid until rollback.
				let malformedReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							prepared.apply(user);
							user.sqlite.exec(
								"UPDATE commander_rules_profile_heads SET updated_at=''",
							);
							malformedReached = true;
							return readCommanderProfileSetupStatus(user, {
								artifact: undefined,
								catalogSourceSnapshotId: input.catalogSourceSnapshotId,
							});
						},
					}),
					typed("malformed-stored-profile"),
				);
				assert.equal(malformedReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				let payloadReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							prepared.apply(user);
							user.sqlite.exec(`INSERT INTO commander_rules_profiles
            SELECT 'authored-malformed-profile',schema_version,format,effective_date,artifact_sha256,
              catalog_source_snapshot_id,source_artifact_json,'{}',installed_at
            FROM commander_rules_profiles WHERE profile_id='authored-profile-setup-v1';
            UPDATE commander_rules_profile_heads SET profile_id='authored-malformed-profile';`);
							payloadReached = true;
							return readCommanderProfileSetupStatus(user, {
								artifact: undefined,
								catalogSourceSnapshotId: input.catalogSourceSnapshotId,
							});
						},
					}),
					typed("malformed-stored-profile"),
				);
				assert.equal(payloadReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// This payload passes the installed schema's ID agreement, but repeats
				// one English name instead of matching the trusted artifact's names.
				let duplicateNamesReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							const duplicate = structuredClone(review.installed);
							duplicate.bannedCards.push({
								...duplicate.bannedCards[0]!,
								// Deliberately forged payload: only schema validity is needed.
								// The authored catalog contains one playable Oracle identity.
								oracleId: "10000000-0000-4000-8000-000000000002" as (typeof duplicate.bannedCards)[number]["oracleId"],
							});
							duplicate.profile.bannedOracleIds = {
								state: "known",
								value: duplicate.bannedCards.map((card) => card.oracleId),
							};
							installedCommanderRulesProfileSchema.parse(duplicate);
							user.sqlite
								.prepare(
									"INSERT INTO commander_rules_profiles VALUES(?,1,?,?,?,?,?,?,?)",
								)
								.run(
									review.profileId,
									duplicate.profile.format,
									duplicate.profile.effectiveDate,
									duplicate.artifactSha256,
									duplicate.catalogSourceSnapshotId,
									JSON.stringify(review.artifact),
									JSON.stringify(duplicate),
									duplicate.installedAt,
								);
							user.sqlite
								.prepare(
									"INSERT INTO commander_rules_profile_heads VALUES('commander-paper-multiplayer',?,?)",
								)
								.run(review.profileId, duplicate.installedAt);
							duplicateNamesReached = true;
							return readCommanderProfileSetupStatus(user, {
								artifact: undefined,
								catalogSourceSnapshotId: input.catalogSourceSnapshotId,
							});
						},
					}),
					(error: unknown) =>
						typed("malformed-stored-profile")(error) &&
						(error as Error).cause instanceof Error &&
						((error as Error).cause as Error).message ===
							"Stored profile metadata and payload disagree.",
				);
				assert.equal(duplicateNamesReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// Existing date-only historical head values are exact opaque text, not
				// normalized timestamps; they remain readable under the setup status seam.
				let historicalHeadReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							prepared.apply(user);
							user.sqlite.exec(
								"UPDATE commander_rules_profile_heads SET updated_at='2026-09-28'",
							);
							const status = readCommanderProfileSetupStatus(user, {
								artifact: undefined,
								catalogSourceSnapshotId: input.catalogSourceSnapshotId,
							});
							assert.equal(status.expectedProfileHead?.updatedAt, "2026-09-28");
							assert.equal(
								status.installed?.profile.profileId,
								input.artifact.profileId,
							);
							historicalHeadReached = true;
							throw new Error("authored historical head rollback");
						},
					}),
					/authored historical head rollback/u,
				);
				assert.equal(historicalHeadReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// The readonly lease cannot see this uncommitted active facts head change.
				// The core must inspect the writer's owned tables rather than retained ID lookup.
				let factsReached = false;
				await assert.rejects(
					stores.writer.apply(lease, {
						registry: prepared.registry,
						apply(user) {
							assert.equal(
								user.sqlite
									.prepare(
										"UPDATE commander_fact_snapshots SET status='superseded' WHERE id=? AND status='active'",
									)
									.run(input.factsSourceSnapshotId).changes,
								1,
							);
							factsReached = true;
							return prepared.apply(user);
						},
					}),
					typed("review-stale"),
				);
				assert.equal(factsReached, true);
				assert.deepEqual(snapshot(lease.connection), before);

				// Caller objects are private clones; changing their contents cannot redirect Apply.
				applyInput.fingerprint = "0".repeat(64);
				const installed = await stores.writer.apply(lease, prepared);
				assert.equal(installed.profile.profileId, fixture.artifact.profileId);
				assert.equal(
					installed.catalogSourceSnapshotId,
					input.catalogSourceSnapshotId,
				);
				assert.equal(
					installed.factsSourceSnapshotId,
					input.factsSourceSnapshotId,
				);
			} finally {
				lease.release();
			}
		}
		const after = await takeSnapshot();
		assert(
			BigInt(after.token.referenceEpoch) > BigInt(before.token.referenceEpoch),
		);
		assert.equal(after.schema, before.schema);
		const mutable = new Set([
			"commander_rules_profiles",
			"commander_rules_profile_heads",
			"catalog_sources",
			"catalog_oracle_identities",
			"catalog_reference_control",
			"catalog_reference_origins",
		]);
		for (const table of before.tables) {
			if (!mutable.has(table.table))
				assert.deepEqual(
					after.tables.find((row) => row.table === table.table),
					table,
					`Successful setup preserves ${table.table}`,
				);
		}
		const lease = await stores.reader.acquire();
		try {
			const selected = readCommanderProfileSetupStatus(lease.connection, {
				artifact: undefined,
				catalogSourceSnapshotId: input.catalogSourceSnapshotId,
			});
			assert.equal(selected.reason, "candidate-unavailable");
			assert.equal(
				selected.installed?.profile.profileId,
				fixture.artifact.profileId,
			);
			assert(selected.expectedProfileHead);
			assert.throws(
				() => reviewCommanderProfileSetup(lease.connection, input),
				typed("active-profile-head"),
			);
		} finally {
			lease.release();
		}
	} finally {
		stores.close();
	}
	const bundle = join(root, "bundle"),
		restored = join(root, "restored");
	await createProductionCompositionBackup({
		...fixture.handle,
		destinationDirectory: bundle,
	});
	await restoreProductionCompositionBackup({
		...fixture.handle,
		backupDirectory: bundle,
		destinationDirectory: restored,
	});
	const checkpoint = join(restored, "restoration.json");
	const recovered = await openProductionApplicationStores(
		await readProductionApplicationHandle(
			checkpoint,
			await sha256File(checkpoint),
		),
	);
	try {
		const lease = await recovered.reader.acquire();
		try {
			const status = readCommanderProfileSetupStatus(lease.connection, {
				artifact: undefined,
				catalogSourceSnapshotId: input.catalogSourceSnapshotId,
			});
			assert.equal(
				status.installed?.factsSourceSnapshotId,
				input.factsSourceSnapshotId,
			);
			assert.equal(
				status.installed?.profile.profileId,
				fixture.artifact.profileId,
			);
		} finally {
			lease.release();
		}
	} finally {
		recovered.close();
	}
	console.log(
		JSON.stringify({
			privateInputUsed: false,
			selectable: false,
			populatedFacts: true,
			initialInstallOnly: true,
			immutablePreparedPlan: true,
			callerFingerprintChecked: true,
			malformedActiveFailClosed: true,
			transactionLocalHeadAndFactsGuard: true,
			candidateCollisionRefused: true,
			lateFaultAllStateRollback: true,
			independentBackupRestore: true,
		}),
	);
} finally {
	assert(
		/^fixture-[^\\/]+$/u.test(relative(parent, root)),
		"Cleanup restricted to authored fixture root",
	);
	await removeCommanderProfileSetupFixture(root);
}
