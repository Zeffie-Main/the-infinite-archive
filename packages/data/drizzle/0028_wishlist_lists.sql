-- Several wishlists, each entry one card in one printing (or any) and one finish (or any). Deck wants become wanted
-- copies; `convertWishlist` in wishlist-lists-upgrade.ts does the same for the verified split store.
CREATE TEMP TABLE `__old_items` AS
	SELECT `id`, `wishlist_id`, `oracle_id`, `name`, `manual_quantity`, `note`, `created_at`, `updated_at`,
		json_extract(`printing_json`, '$.printingId') AS `printing_id`,
		json_extract(`printing_json`, '$.finish.value') AS `finish`
	FROM `wishlist_items`;--> statement-breakpoint
CREATE TEMP TABLE `__old_wants` AS
	SELECT `item_id`, `deck_id`, `added_at`, `missing_quantity`,
		json_extract(`printing_json`, '$.printingId') AS `printing_id`,
		json_extract(`printing_json`, '$.finish.value') AS `finish`
	FROM `wishlist_deck_wants`;--> statement-breakpoint
CREATE TEMP TABLE `__parts` AS
	SELECT `id` AS `item_id`, '' AS `added_at`, '' AS `deck_id`, `manual_quantity` AS `copies`, `printing_id`, `finish`
	FROM `__old_items` WHERE `manual_quantity` > 0
	UNION ALL
	SELECT `item_id`, `added_at`, `deck_id`, `missing_quantity`,
		iif(`own`, `item_printing_id`, `printing_id`), iif(`own`, `item_finish`, `finish`)
	FROM (
		SELECT `want`.*, `item`.`printing_id` AS `item_printing_id`, `item`.`finish` AS `item_finish`,
			`item`.`printing_id` IS NOT NULL AND (`want`.`printing_id` IS NULL OR `item`.`manual_quantity` = 0) AS `own`
		FROM `__old_wants` AS `want` JOIN `__old_items` AS `item` ON `item`.`id` = `want`.`item_id`
	);--> statement-breakpoint
CREATE TEMP TABLE `__old_lists` AS SELECT `id`, `name`, `revision`, `created_at`, `updated_at` FROM `wishlists`;--> statement-breakpoint
DROP TABLE `wishlist_deck_wants`;--> statement-breakpoint
DROP TABLE `wishlist_items`;--> statement-breakpoint
DROP TABLE `wishlists`;--> statement-breakpoint
CREATE TABLE `wishlists` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`accent_color` text,
	`cover_printing_id` text,
	`cover_face_index` integer,
	`cover_size` text,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text,
	CONSTRAINT "wishlists_name_check" CHECK("wishlists"."name" = trim("wishlists"."name") AND length("wishlists"."name") BETWEEN 1 AND 100),
	CONSTRAINT "wishlists_accent_check" CHECK("wishlists"."accent_color" IS NULL OR "wishlists"."accent_color" GLOB '#[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]'),
	CONSTRAINT "wishlists_cover_check" CHECK(("wishlists"."cover_printing_id" IS NULL AND "wishlists"."cover_face_index" IS NULL AND "wishlists"."cover_size" IS NULL) OR ("wishlists"."cover_printing_id" IS NOT NULL AND "wishlists"."cover_face_index" IS NOT NULL AND "wishlists"."cover_size" IS NOT NULL AND "wishlists"."cover_size" IN ('small', 'normal'))),
	CONSTRAINT "wishlists_revision_check" CHECK("wishlists"."revision" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX `wishlists_name_unique` ON `wishlists` (`name_key`);--> statement-breakpoint
CREATE TABLE `wishlist_items` (
	`id` text PRIMARY KEY NOT NULL,
	`wishlist_id` text NOT NULL,
	`oracle_id` text NOT NULL,
	`name` text NOT NULL,
	`quantity` integer NOT NULL,
	`printing_id` text,
	`finish` text,
	`note` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`wishlist_id`) REFERENCES `wishlists`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "wishlist_items_quantity_check" CHECK("wishlist_items"."quantity" BETWEEN 1 AND 10000),
	CONSTRAINT "wishlist_items_finish_check" CHECK("wishlist_items"."finish" IS NULL OR "wishlist_items"."finish" IN ('nonfoil', 'foil', 'etched')),
	CONSTRAINT "wishlist_items_name_check" CHECK(length("wishlist_items"."name") BETWEEN 1 AND 500),
	CONSTRAINT "wishlist_items_note_check" CHECK(length("wishlist_items"."note") <= 500)
);--> statement-breakpoint
-- COALESCE keeps "any printing" and "any finish" unique too: SQLite treats every NULL as different.
CREATE UNIQUE INDEX `wishlist_items_entry_unique` ON `wishlist_items` (`wishlist_id`, `oracle_id`, COALESCE(`printing_id`, ''), COALESCE(`finish`, ''));--> statement-breakpoint
INSERT INTO `wishlists`(`id`, `name`, `name_key`, `revision`, `created_at`, `updated_at`)
	SELECT `id`, `name`, lower(`name`), `revision`, `created_at`, `updated_at` FROM `__old_lists`;--> statement-breakpoint
INSERT INTO `wishlist_items`(`id`, `wishlist_id`, `oracle_id`, `name`, `quantity`, `printing_id`, `finish`, `note`, `created_at`, `updated_at`)
	SELECT iif(`part`.`place` = 1, `item`.`id`, lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
		`item`.`wishlist_id`, `item`.`oracle_id`, `item`.`name`, `part`.`copies`, `part`.`printing_id`, `part`.`finish`,
		iif(`part`.`place` = 1, `item`.`note`, ''), `item`.`created_at`, `item`.`updated_at`
	FROM `__old_items` AS `item` JOIN (
		SELECT `item_id`, `printing_id`, `finish`, sum(`copies`) AS `copies`,
			row_number() OVER (PARTITION BY `item_id` ORDER BY min(`added_at`), min(`deck_id`)) AS `place`
		FROM `__parts` GROUP BY `item_id`, `printing_id`, `finish`
	) AS `part` ON `part`.`item_id` = `item`.`id`;--> statement-breakpoint
-- Refuse, inside the migration transaction, a conversion that changes the number of wanted copies or overfills a list.
CREATE TEMP TABLE `__guard` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `__guard` SELECT (SELECT coalesce(sum(`quantity`), 0) FROM `wishlist_items`) =
	(SELECT coalesce(sum(`manual_quantity`), 0) FROM `__old_items`) + (SELECT coalesce(sum(`missing_quantity`), 0) FROM `__old_wants`);--> statement-breakpoint
INSERT INTO `__guard` SELECT count(*) <= 20000 FROM `wishlist_items`;--> statement-breakpoint
INSERT INTO `__guard` SELECT count(*) = 0 FROM pragma_foreign_key_check('wishlist_items');--> statement-breakpoint
DROP TABLE `__guard`;--> statement-breakpoint
DROP TABLE `__parts`;--> statement-breakpoint
DROP TABLE `__old_wants`;--> statement-breakpoint
DROP TABLE `__old_items`;--> statement-breakpoint
DROP TABLE `__old_lists`;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '28' WHERE `key` = 'schema_version';
