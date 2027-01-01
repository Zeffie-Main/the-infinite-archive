CREATE TABLE `commander_catalog_fact_snapshots` (
	`source_snapshot_id` text PRIMARY KEY NOT NULL,
	`schema_version` integer NOT NULL,
	`fact_count` integer NOT NULL,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE cascade,
	CONSTRAINT "commander_catalog_fact_snapshots_schema_check" CHECK("commander_catalog_fact_snapshots"."schema_version" = 1),
	CONSTRAINT "commander_catalog_fact_snapshots_count_check" CHECK("commander_catalog_fact_snapshots"."fact_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `commander_catalog_facts` (
	`source_snapshot_id` text NOT NULL,
	`oracle_id` text NOT NULL,
	`schema_version` integer NOT NULL,
	`facts_json` text NOT NULL,
	PRIMARY KEY(`source_snapshot_id`, `oracle_id`),
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `commander_catalog_fact_snapshots`(`source_snapshot_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "commander_catalog_facts_schema_check" CHECK("commander_catalog_facts"."schema_version" = 1),
	CONSTRAINT "commander_catalog_facts_json_check" CHECK(length("commander_catalog_facts"."facts_json") > 0)
);
--> statement-breakpoint
CREATE INDEX `commander_catalog_facts_oracle_idx` ON `commander_catalog_facts` (`oracle_id`);
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '14' WHERE `key` = 'schema_version';
