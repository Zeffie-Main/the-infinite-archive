PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_commander_rules_profile_heads` (
	`format` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `commander_rules_profiles`(`profile_id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "commander_rules_profile_heads_format_check" CHECK(length("__new_commander_rules_profile_heads"."format") between 1 and 100 and "__new_commander_rules_profile_heads"."format" not glob '*[^a-z0-9-]*')
);
--> statement-breakpoint
INSERT INTO `__new_commander_rules_profile_heads`("format", "profile_id", "updated_at") SELECT "format", "profile_id", "updated_at" FROM `commander_rules_profile_heads`;--> statement-breakpoint
DROP TABLE `commander_rules_profile_heads`;--> statement-breakpoint
ALTER TABLE `__new_commander_rules_profile_heads` RENAME TO `commander_rules_profile_heads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_commander_rules_profiles` (
	`profile_id` text PRIMARY KEY NOT NULL,
	`schema_version` integer NOT NULL,
	`format` text NOT NULL,
	`effective_date` text NOT NULL,
	`artifact_sha256` text NOT NULL,
	`catalog_source_snapshot_id` text NOT NULL,
	`source_artifact_json` text NOT NULL,
	`installed_artifact_json` text NOT NULL,
	`installed_at` text NOT NULL,
	FOREIGN KEY (`catalog_source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "commander_rules_profiles_schema_check" CHECK("__new_commander_rules_profiles"."schema_version" = 1),
	CONSTRAINT "commander_rules_profiles_format_check" CHECK(length("__new_commander_rules_profiles"."format") between 1 and 100 and "__new_commander_rules_profiles"."format" not glob '*[^a-z0-9-]*'),
	CONSTRAINT "commander_rules_profiles_hash_check" CHECK(length("__new_commander_rules_profiles"."artifact_sha256") = 64 and "__new_commander_rules_profiles"."artifact_sha256" = lower("__new_commander_rules_profiles"."artifact_sha256")),
	CONSTRAINT "commander_rules_profiles_json_check" CHECK(length("__new_commander_rules_profiles"."source_artifact_json") > 0 and length("__new_commander_rules_profiles"."installed_artifact_json") > 0)
);
--> statement-breakpoint
INSERT INTO `__new_commander_rules_profiles`("profile_id", "schema_version", "format", "effective_date", "artifact_sha256", "catalog_source_snapshot_id", "source_artifact_json", "installed_artifact_json", "installed_at") SELECT "profile_id", "schema_version", "format", "effective_date", "artifact_sha256", "catalog_source_snapshot_id", "source_artifact_json", "installed_artifact_json", "installed_at" FROM `commander_rules_profiles`;--> statement-breakpoint
DROP TABLE `commander_rules_profiles`;--> statement-breakpoint
ALTER TABLE `__new_commander_rules_profiles` RENAME TO `commander_rules_profiles`;--> statement-breakpoint
CREATE INDEX `commander_rules_profiles_effective_idx` ON `commander_rules_profiles` (`format`,`effective_date`);--> statement-breakpoint
CREATE TRIGGER `commander_rules_profiles_immutable_update`
BEFORE UPDATE ON `commander_rules_profiles`
BEGIN
	SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `commander_rules_profiles_immutable_delete`
BEFORE DELETE ON `commander_rules_profiles`
BEGIN
	SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable');
END;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '27' WHERE `key` = 'schema_version';--> statement-breakpoint
-- Reject a rebuild that would orphan a head or a source pin, inside the migration transaction.
CREATE TEMP TABLE `__fk_guard` (`n` integer NOT NULL CHECK (`n` = 0));--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('commander_rules_profiles');--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('commander_rules_profile_heads');--> statement-breakpoint
DROP TABLE `__fk_guard`;
