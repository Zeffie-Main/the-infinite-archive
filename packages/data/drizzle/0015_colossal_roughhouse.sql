CREATE TABLE `commander_fact_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`feed` text NOT NULL,
	`provider_updated_at` text NOT NULL,
	`retrieved_at` text NOT NULL,
	`content_sha256` text NOT NULL,
	`source_schema` text NOT NULL,
	`schema_version` integer NOT NULL,
	`fact_count` integer NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT "commander_fact_snapshots_schema_check" CHECK("commander_fact_snapshots"."schema_version" = 1),
	CONSTRAINT "commander_fact_snapshots_count_check" CHECK("commander_fact_snapshots"."fact_count" > 0),
	CONSTRAINT "commander_fact_snapshots_status_check" CHECK("commander_fact_snapshots"."status" in ('active', 'superseded'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `commander_fact_snapshots_active_unique` ON `commander_fact_snapshots` (`status`) WHERE "commander_fact_snapshots"."status" = 'active';--> statement-breakpoint
CREATE TABLE `commander_facts` (
	`source_snapshot_id` text NOT NULL,
	`oracle_id` text NOT NULL,
	`english_name` text NOT NULL,
	`schema_version` integer NOT NULL,
	`facts_json` text NOT NULL,
	PRIMARY KEY(`source_snapshot_id`, `oracle_id`),
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `commander_fact_snapshots`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "commander_facts_schema_check" CHECK("commander_facts"."schema_version" = 1)
);
--> statement-breakpoint
CREATE INDEX `commander_facts_name_idx` ON `commander_facts` (`source_snapshot_id`,`english_name`);
--> statement-breakpoint
CREATE TRIGGER commander_facts_update_immutable BEFORE UPDATE ON commander_facts BEGIN SELECT RAISE(ABORT,'Commander facts are immutable'); END;
--> statement-breakpoint
CREATE TRIGGER commander_facts_delete_immutable BEFORE DELETE ON commander_facts BEGIN SELECT RAISE(ABORT,'Commander facts are immutable'); END;
--> statement-breakpoint
CREATE TRIGGER commander_fact_snapshot_provenance_immutable BEFORE UPDATE OF id,provider,feed,provider_updated_at,retrieved_at,content_sha256,source_schema,schema_version,fact_count ON commander_fact_snapshots BEGIN SELECT RAISE(ABORT,'Commander facts provenance is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER commander_fact_snapshot_delete_immutable BEFORE DELETE ON commander_fact_snapshots BEGIN SELECT RAISE(ABORT,'Commander facts history is immutable'); END;
--> statement-breakpoint
UPDATE app_metadata SET value = '16' WHERE key = 'schema_version';
