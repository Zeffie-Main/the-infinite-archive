CREATE TABLE `commander_rules_profile_heads` (
	`format` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`profile_id`) REFERENCES `commander_rules_profiles`(`profile_id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "commander_rules_profile_heads_format_check" CHECK("commander_rules_profile_heads"."format" = 'commander-paper-multiplayer')
);
--> statement-breakpoint
CREATE TABLE `commander_rules_profiles` (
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
	CONSTRAINT "commander_rules_profiles_schema_check" CHECK("commander_rules_profiles"."schema_version" = 1),
	CONSTRAINT "commander_rules_profiles_format_check" CHECK("commander_rules_profiles"."format" = 'commander-paper-multiplayer'),
	CONSTRAINT "commander_rules_profiles_hash_check" CHECK(length("commander_rules_profiles"."artifact_sha256") = 64 and "commander_rules_profiles"."artifact_sha256" = lower("commander_rules_profiles"."artifact_sha256")),
	CONSTRAINT "commander_rules_profiles_json_check" CHECK(length("commander_rules_profiles"."source_artifact_json") > 0 and length("commander_rules_profiles"."installed_artifact_json") > 0)
);
--> statement-breakpoint
CREATE INDEX `commander_rules_profiles_effective_idx` ON `commander_rules_profiles` (`format`,`effective_date`);
--> statement-breakpoint
CREATE TRIGGER `commander_rules_profiles_immutable_update`
BEFORE UPDATE ON `commander_rules_profiles`
BEGIN
	SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `commander_rules_profiles_immutable_delete`
BEFORE DELETE ON `commander_rules_profiles`
BEGIN
	SELECT RAISE(ABORT, 'installed Commander rules profiles are immutable');
END;
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '15' WHERE `key` = 'schema_version';
