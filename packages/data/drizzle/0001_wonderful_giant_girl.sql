CREATE TABLE `card_relations` (
	`source_printing_id` text NOT NULL,
	`related_scryfall_id` text NOT NULL,
	`component` text NOT NULL,
	`related_name` text NOT NULL,
	`related_normalized_name` text NOT NULL,
	`related_type_line` text,
	`related_uri` text,
	`related_printing_id` text,
	`resolution_state` text NOT NULL,
	`resolution_reason` text,
	`source_snapshot_id` text NOT NULL,
	PRIMARY KEY(`source_printing_id`, `related_scryfall_id`, `component`),
	FOREIGN KEY (`source_printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`related_printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "card_relations_component_check" CHECK(length("card_relations"."component") > 0),
	CONSTRAINT "card_relations_related_name_check" CHECK(length("card_relations"."related_normalized_name") > 0),
	CONSTRAINT "card_relations_resolution_check" CHECK(("card_relations"."resolution_state" = 'resolved' and "card_relations"."related_printing_id" is not null and "card_relations"."resolution_reason" is null)
        or ("card_relations"."resolution_state" = 'unresolved' and "card_relations"."related_printing_id" is null and "card_relations"."resolution_reason" is not null))
);
--> statement-breakpoint
CREATE INDEX `card_relations_related_idx` ON `card_relations` (`related_scryfall_id`);--> statement-breakpoint
CREATE INDEX `card_relations_source_idx` ON `card_relations` (`source_printing_id`);--> statement-breakpoint
CREATE INDEX `card_relations_related_name_idx` ON `card_relations` (`related_normalized_name`);--> statement-breakpoint
CREATE TABLE `oracle_name_aliases` (
	`oracle_id` text NOT NULL,
	`alias_kind` text NOT NULL,
	`face_index` integer NOT NULL,
	`name` text NOT NULL,
	`normalized_name` text NOT NULL,
	`source_snapshot_id` text NOT NULL,
	PRIMARY KEY(`oracle_id`, `alias_kind`, `face_index`),
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "oracle_name_aliases_kind_check" CHECK(("oracle_name_aliases"."alias_kind" = 'primary' and "oracle_name_aliases"."face_index" = -1)
        or ("oracle_name_aliases"."alias_kind" = 'face' and "oracle_name_aliases"."face_index" >= 0)),
	CONSTRAINT "oracle_name_aliases_normalized_check" CHECK(length("oracle_name_aliases"."normalized_name") > 0)
);
--> statement-breakpoint
CREATE INDEX `oracle_name_aliases_normalized_idx` ON `oracle_name_aliases` (`normalized_name`);--> statement-breakpoint
CREATE TABLE `printing_name_aliases` (
	`printing_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`normalized_name` text NOT NULL,
	`language` text NOT NULL,
	`source_snapshot_id` text NOT NULL,
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "printing_name_aliases_normalized_check" CHECK(length("printing_name_aliases"."normalized_name") > 0)
);
--> statement-breakpoint
CREATE INDEX `printing_name_aliases_normalized_idx` ON `printing_name_aliases` (`normalized_name`);--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '2' WHERE `key` = 'schema_version';
