CREATE TABLE `collection_snapshot_lots` (
	`snapshot_id` text NOT NULL,
	`inventory_lot_id` text NOT NULL,
	PRIMARY KEY(`snapshot_id`, `inventory_lot_id`),
	FOREIGN KEY (`snapshot_id`) REFERENCES `collection_snapshots`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`inventory_lot_id`) REFERENCES `inventory_lots`(`id`) ON UPDATE cascade ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `collection_snapshot_lots_inventory_idx` ON `collection_snapshot_lots` (`inventory_lot_id`);--> statement-breakpoint
CREATE TABLE `collection_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`source_namespace` text NOT NULL,
	`previous_snapshot_id` text,
	`import_batch_id` text,
	`operation` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_namespace`) REFERENCES `collection_sources`(`namespace`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`previous_snapshot_id`) REFERENCES `collection_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "collection_snapshots_operation_check" CHECK(("collection_snapshots"."operation" = 'import-replace' and "collection_snapshots"."import_batch_id" is not null)
        or ("collection_snapshots"."operation" = 'manual-edit' and "collection_snapshots"."import_batch_id" is null))
);
--> statement-breakpoint
CREATE INDEX `collection_snapshots_source_idx` ON `collection_snapshots` (`source_namespace`,`created_at`);--> statement-breakpoint
CREATE TABLE `collection_source_heads` (
	`source_namespace` text PRIMARY KEY NOT NULL,
	`active_snapshot_id` text NOT NULL,
	FOREIGN KEY (`source_namespace`) REFERENCES `collection_sources`(`namespace`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`active_snapshot_id`) REFERENCES `collection_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `collection_source_heads_snapshot_idx` ON `collection_source_heads` (`active_snapshot_id`);--> statement-breakpoint
CREATE TABLE `collection_sources` (
	`namespace` text PRIMARY KEY NOT NULL,
	`source_kind` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "collection_sources_namespace_check" CHECK(length(trim("collection_sources"."namespace")) > 0),
	CONSTRAINT "collection_sources_kind_check" CHECK("collection_sources"."source_kind" in ('import', 'manual'))
);
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '3' WHERE `key` = 'schema_version';
