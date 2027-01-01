PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_printing_name_aliases` (
	`printing_id` text NOT NULL,
	`alias_kind` text DEFAULT 'printed' NOT NULL,
	`face_index` integer DEFAULT -1 NOT NULL,
	`name` text NOT NULL,
	`normalized_name` text NOT NULL,
	`language` text NOT NULL,
	`source_snapshot_id` text NOT NULL,
	PRIMARY KEY(`printing_id`, `alias_kind`, `face_index`),
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "printing_name_aliases_normalized_check" CHECK(length("__new_printing_name_aliases"."normalized_name") > 0),
	CONSTRAINT "printing_name_aliases_kind_check" CHECK(("__new_printing_name_aliases"."alias_kind" = 'printed' and "__new_printing_name_aliases"."face_index" = -1)
        or ("__new_printing_name_aliases"."alias_kind" = 'flavor' and "__new_printing_name_aliases"."face_index" >= -1))
);
--> statement-breakpoint
INSERT INTO `__new_printing_name_aliases`("printing_id", "alias_kind", "face_index", "name", "normalized_name", "language", "source_snapshot_id") SELECT "printing_id", 'printed', -1, "name", "normalized_name", "language", "source_snapshot_id" FROM `printing_name_aliases`;--> statement-breakpoint
DROP TABLE `printing_name_aliases`;--> statement-breakpoint
ALTER TABLE `__new_printing_name_aliases` RENAME TO `printing_name_aliases`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `printing_name_aliases_normalized_idx` ON `printing_name_aliases` (`normalized_name`);--> statement-breakpoint
ALTER TABLE `printings` ADD `flavor_name` text;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '21' WHERE `key` = 'schema_version';