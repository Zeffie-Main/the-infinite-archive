CREATE TABLE `wishlists` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text,
	CONSTRAINT "wishlists_name_check" CHECK(length("wishlists"."name") BETWEEN 1 AND 100),
	CONSTRAINT "wishlists_revision_check" CHECK("wishlists"."revision" >= 0)
);
--> statement-breakpoint
INSERT INTO `wishlists` (`id`, `name`, `revision`, `created_at`) VALUES ('00000000-0000-4000-8000-000000000001', 'Wishlist', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
--> statement-breakpoint
CREATE TABLE `wishlist_items` (
	`id` text PRIMARY KEY NOT NULL,
	`wishlist_id` text NOT NULL,
	`oracle_id` text NOT NULL,
	`name` text NOT NULL,
	`manual_quantity` integer NOT NULL,
	`printing_json` text NOT NULL,
	`note` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`wishlist_id`) REFERENCES `wishlists`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "wishlist_items_quantity_check" CHECK("wishlist_items"."manual_quantity" BETWEEN 0 AND 10000),
	CONSTRAINT "wishlist_items_name_check" CHECK(length("wishlist_items"."name") BETWEEN 1 AND 500),
	CONSTRAINT "wishlist_items_note_check" CHECK(length("wishlist_items"."note") <= 500)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `wishlist_items_oracle_unique` ON `wishlist_items` (`wishlist_id`,`oracle_id`);
--> statement-breakpoint
CREATE TABLE `wishlist_deck_wants` (
	`item_id` text NOT NULL,
	`deck_id` text NOT NULL,
	`deck_title` text NOT NULL,
	`version_id` text NOT NULL,
	`missing_quantity` integer NOT NULL,
	`printing_json` text NOT NULL,
	`added_at` text NOT NULL,
	PRIMARY KEY(`item_id`, `deck_id`),
	FOREIGN KEY (`item_id`) REFERENCES `wishlist_items`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "wishlist_deck_wants_quantity_check" CHECK("wishlist_deck_wants"."missing_quantity" BETWEEN 1 AND 10000)
);
--> statement-breakpoint
CREATE INDEX `wishlist_deck_wants_deck_idx` ON `wishlist_deck_wants` (`deck_id`);
