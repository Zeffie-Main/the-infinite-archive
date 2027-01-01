CREATE TABLE `app_metadata` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `card_faces` (
	`oracle_id` text NOT NULL,
	`face_index` integer NOT NULL,
	`name` text NOT NULL,
	`facts_json` text NOT NULL,
	PRIMARY KEY(`oracle_id`, `face_index`),
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE cascade,
	CONSTRAINT "card_faces_index_check" CHECK("card_faces"."face_index" >= 0)
);
--> statement-breakpoint
CREATE INDEX `card_faces_name_idx` ON `card_faces` (`name`);--> statement-breakpoint
CREATE TABLE `import_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`source_namespace` text NOT NULL,
	`content_sha256` text NOT NULL,
	`adapter_version` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`applied_at` text,
	CONSTRAINT "import_batches_status_check" CHECK("import_batches"."status" in ('preview', 'applied', 'incomplete', 'rejected', 'reversed')),
	CONSTRAINT "import_batches_hash_check" CHECK(length("import_batches"."content_sha256") = 64 and "import_batches"."content_sha256" = lower("import_batches"."content_sha256"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `import_batches_source_hash_unique` ON `import_batches` (`source_namespace`,`content_sha256`);--> statement-breakpoint
CREATE TABLE `import_rows` (
	`batch_id` text NOT NULL,
	`row_ordinal` integer NOT NULL,
	`raw_values_json` text NOT NULL,
	`resolution_state` text NOT NULL,
	`resolution_json` text NOT NULL,
	`resolved_oracle_id` text,
	`resolved_printing_id` text,
	PRIMARY KEY(`batch_id`, `row_ordinal`),
	FOREIGN KEY (`batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`resolved_oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`resolved_printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`resolved_printing_id`,`resolved_oracle_id`) REFERENCES `printings`(`printing_id`,`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "import_rows_ordinal_check" CHECK("import_rows"."row_ordinal" > 0),
	CONSTRAINT "import_rows_resolution_state_check" CHECK("import_rows"."resolution_state" in ('matched', 'ambiguous', 'invalid', 'unresolved'))
);
--> statement-breakpoint
CREATE TABLE `inventory_lots` (
	`id` text PRIMARY KEY NOT NULL,
	`oracle_id` text,
	`printing_id` text,
	`finish` text,
	`condition` text NOT NULL,
	`language` text,
	`quantity` integer NOT NULL,
	`source_kind` text NOT NULL,
	`source_namespace` text NOT NULL,
	`import_batch_id` text,
	`import_row_ordinal` integer,
	`purchase_price_amount` text,
	`purchase_price_currency` text,
	`acquired_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`,`oracle_id`) REFERENCES `printings`(`printing_id`,`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`,`finish`) REFERENCES `printing_finishes`(`printing_id`,`finish`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`import_batch_id`,`import_row_ordinal`) REFERENCES `import_rows`(`batch_id`,`row_ordinal`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "inventory_lots_quantity_check" CHECK("inventory_lots"."quantity" > 0),
	CONSTRAINT "inventory_lots_finish_check" CHECK("inventory_lots"."finish" is null or "inventory_lots"."finish" in ('nonfoil', 'foil', 'etched')),
	CONSTRAINT "inventory_lots_identity_check" CHECK("inventory_lots"."oracle_id" is not null or "inventory_lots"."printing_id" is not null),
	CONSTRAINT "inventory_lots_import_provenance_check" CHECK(("inventory_lots"."source_kind" = 'manual' and "inventory_lots"."import_batch_id" is null and "inventory_lots"."import_row_ordinal" is null)
        or ("inventory_lots"."source_kind" = 'import' and "inventory_lots"."import_batch_id" is not null and "inventory_lots"."import_row_ordinal" is not null)),
	CONSTRAINT "inventory_lots_purchase_price_check" CHECK(("inventory_lots"."purchase_price_amount" is null and "inventory_lots"."purchase_price_currency" is null)
        or ("inventory_lots"."purchase_price_amount" is not null and "inventory_lots"."purchase_price_currency" is not null)),
	CONSTRAINT "inventory_lots_source_kind_check" CHECK("inventory_lots"."source_kind" in ('import', 'manual'))
);
--> statement-breakpoint
CREATE INDEX `inventory_lots_oracle_idx` ON `inventory_lots` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `inventory_lots_printing_idx` ON `inventory_lots` (`printing_id`);--> statement-breakpoint
CREATE INDEX `inventory_lots_source_idx` ON `inventory_lots` (`source_namespace`);--> statement-breakpoint
CREATE TABLE `oracle_cards` (
	`oracle_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`layout` text NOT NULL,
	`color_identity_json` text NOT NULL,
	`schema_version` integer NOT NULL,
	`source_snapshot_id` text NOT NULL,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `oracle_cards_name_idx` ON `oracle_cards` (`name`);--> statement-breakpoint
CREATE TABLE `price_observations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`printing_id` text NOT NULL,
	`finish` text NOT NULL,
	`condition` text,
	`currency` text,
	`amount_text` text,
	`amount_state` text NOT NULL,
	`amount_reason` text,
	`provider` text NOT NULL,
	`basis` text NOT NULL,
	`provider_item_id` text,
	`purchase_uri` text,
	`availability_state` text NOT NULL,
	`available` integer,
	`availability_reason` text,
	`observed_at` text NOT NULL,
	`source_snapshot_id` text,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`,`finish`) REFERENCES `printing_finishes`(`printing_id`,`finish`) ON UPDATE cascade ON DELETE cascade,
	CONSTRAINT "price_observations_amount_state_check" CHECK(("price_observations"."amount_state" = 'known' and "price_observations"."amount_text" is not null and "price_observations"."currency" is not null and "price_observations"."amount_reason" is null)
        or ("price_observations"."amount_state" = 'unknown' and "price_observations"."amount_text" is null and "price_observations"."amount_reason" is not null)),
	CONSTRAINT "price_observations_availability_state_check" CHECK(("price_observations"."availability_state" = 'known' and "price_observations"."available" is not null and "price_observations"."availability_reason" is null)
        or ("price_observations"."availability_state" = 'unknown' and "price_observations"."available" is null and "price_observations"."availability_reason" is not null))
);
--> statement-breakpoint
CREATE INDEX `price_observations_lookup_idx` ON `price_observations` (`printing_id`,`finish`,`currency`,`provider`,`observed_at`);--> statement-breakpoint
CREATE TABLE `printing_finishes` (
	`printing_id` text NOT NULL,
	`finish` text NOT NULL,
	PRIMARY KEY(`printing_id`, `finish`),
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	CONSTRAINT "printing_finishes_finish_check" CHECK("printing_finishes"."finish" in ('nonfoil', 'foil', 'etched'))
);
--> statement-breakpoint
CREATE TABLE `printings` (
	`printing_id` text PRIMARY KEY NOT NULL,
	`oracle_id` text,
	`oracle_id_state` text NOT NULL,
	`oracle_id_reason` text,
	`name` text NOT NULL,
	`set_code` text NOT NULL,
	`collector_number` text NOT NULL,
	`language` text NOT NULL,
	`released_at` text,
	`released_at_state` text NOT NULL,
	`released_at_reason` text,
	`games_json` text NOT NULL,
	`schema_version` integer NOT NULL,
	`source_snapshot_id` text NOT NULL,
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "printings_oracle_state_check" CHECK(("printings"."oracle_id_state" = 'known' and "printings"."oracle_id" is not null and "printings"."oracle_id_reason" is null)
        or ("printings"."oracle_id_state" = 'unknown' and "printings"."oracle_id" is null and "printings"."oracle_id_reason" is not null)),
	CONSTRAINT "printings_release_state_check" CHECK(("printings"."released_at_state" = 'known' and "printings"."released_at" is not null and "printings"."released_at_reason" is null)
        or ("printings"."released_at_state" = 'unknown' and "printings"."released_at" is null and "printings"."released_at_reason" is not null))
);
--> statement-breakpoint
CREATE INDEX `printings_oracle_idx` ON `printings` (`oracle_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `printings_printing_oracle_unique` ON `printings` (`printing_id`,`oracle_id`);--> statement-breakpoint
CREATE INDEX `printings_set_collector_language_idx` ON `printings` (`set_code`,`collector_number`,`language`);--> statement-breakpoint
CREATE TABLE `source_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`feed` text NOT NULL,
	`provider_updated_at` text,
	`provider_updated_state` text NOT NULL,
	`provider_updated_reason` text,
	`retrieved_at` text NOT NULL,
	`content_sha256` text NOT NULL,
	`source_schema` text NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT "source_snapshots_status_check" CHECK("source_snapshots"."status" in ('staging', 'active', 'failed', 'superseded')),
	CONSTRAINT "source_snapshots_provider_time_state_check" CHECK(("source_snapshots"."provider_updated_state" = 'known' and "source_snapshots"."provider_updated_at" is not null and "source_snapshots"."provider_updated_reason" is null)
        or ("source_snapshots"."provider_updated_state" = 'unknown' and "source_snapshots"."provider_updated_at" is null and "source_snapshots"."provider_updated_reason" is not null)),
	CONSTRAINT "source_snapshots_hash_check" CHECK(length("source_snapshots"."content_sha256") = 64 and "source_snapshots"."content_sha256" = lower("source_snapshots"."content_sha256"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_snapshots_active_feed_unique` ON `source_snapshots` (`provider`,`feed`) WHERE "source_snapshots"."status" = 'active';--> statement-breakpoint
CREATE INDEX `source_snapshots_feed_idx` ON `source_snapshots` (`provider`,`feed`,`retrieved_at`);--> statement-breakpoint
INSERT INTO `app_metadata` (`key`, `value`) VALUES ('schema_version', '1');
