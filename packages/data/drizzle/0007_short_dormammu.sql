CREATE TABLE `deck_entries` (
	`version_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`board` text NOT NULL,
	`quantity` integer NOT NULL,
	`name` text NOT NULL,
	`identity_state` text NOT NULL,
	`oracle_id` text,
	`unresolved_id` text,
	`unknown_reason` text,
	`unknown_detail` text,
	`printing_state` text NOT NULL,
	`printing_id` text,
	`finish_state` text,
	`finish` text,
	PRIMARY KEY(`version_id`, `entry_id`),
	FOREIGN KEY (`version_id`) REFERENCES `deck_versions`(`id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`oracle_id`) REFERENCES `oracle_cards`(`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`,`oracle_id`) REFERENCES `printings`(`printing_id`,`oracle_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`printing_id`,`finish`) REFERENCES `printing_finishes`(`printing_id`,`finish`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "deck_entries_board_check" CHECK("deck_entries"."board" in ('commander', 'mainboard', 'companion', 'considering', 'maybeboard')),
	CONSTRAINT "deck_entries_quantity_check" CHECK("deck_entries"."quantity" > 0),
	CONSTRAINT "deck_entries_name_check" CHECK(length(trim("deck_entries"."name")) > 0),
	CONSTRAINT "deck_entries_identity_check" CHECK(("deck_entries"."identity_state" = 'known' and "deck_entries"."oracle_id" is not null and "deck_entries"."unresolved_id" is null and "deck_entries"."unknown_reason" is null and "deck_entries"."unknown_detail" is null)
        or ("deck_entries"."identity_state" = 'unknown' and "deck_entries"."oracle_id" is null and "deck_entries"."unresolved_id" is not null and "deck_entries"."unknown_reason" is not null)),
	CONSTRAINT "deck_entries_printing_check" CHECK(("deck_entries"."printing_state" = 'unlocked' and "deck_entries"."printing_id" is null and "deck_entries"."finish_state" is null and "deck_entries"."finish" is null)
        or ("deck_entries"."identity_state" = 'known' and "deck_entries"."printing_state" = 'printing' and "deck_entries"."printing_id" is not null and "deck_entries"."finish_state" = 'any' and "deck_entries"."finish" is null)
        or ("deck_entries"."identity_state" = 'known' and "deck_entries"."printing_state" = 'printing' and "deck_entries"."printing_id" is not null and "deck_entries"."finish_state" = 'exact' and "deck_entries"."finish" in ('nonfoil', 'foil', 'etched')))
);
--> statement-breakpoint
CREATE INDEX `deck_entries_version_board_idx` ON `deck_entries` (`version_id`,`board`);--> statement-breakpoint
CREATE INDEX `deck_entries_oracle_idx` ON `deck_entries` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `deck_entries_printing_idx` ON `deck_entries` (`printing_id`);--> statement-breakpoint
CREATE TABLE `deck_heads` (
	`deck_id` text PRIMARY KEY NOT NULL,
	`active_version_id` text NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`deck_id`,`active_version_id`) REFERENCES `deck_versions`(`deck_id`,`id`) ON UPDATE cascade ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `deck_heads_active_version_idx` ON `deck_heads` (`active_version_id`);--> statement-breakpoint
CREATE TABLE `deck_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`deck_id` text NOT NULL,
	`revision` integer NOT NULL,
	`previous_version_id` text,
	`created_at` text NOT NULL,
	`title` text NOT NULL,
	`format` text NOT NULL,
	`notes` text NOT NULL,
	`preferences_json` text NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`deck_id`,`previous_version_id`) REFERENCES `deck_versions`(`deck_id`,`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "deck_versions_revision_check" CHECK("deck_versions"."revision" > 0),
	CONSTRAINT "deck_versions_predecessor_check" CHECK(("deck_versions"."revision" = 1 and "deck_versions"."previous_version_id" is null)
        or ("deck_versions"."revision" > 1 and "deck_versions"."previous_version_id" is not null)),
	CONSTRAINT "deck_versions_format_check" CHECK("deck_versions"."format" = 'commander-paper-multiplayer'),
	CONSTRAINT "deck_versions_title_check" CHECK(length(trim("deck_versions"."title")) > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deck_versions_deck_revision_unique` ON `deck_versions` (`deck_id`,`revision`);--> statement-breakpoint
CREATE UNIQUE INDEX `deck_versions_deck_id_unique` ON `deck_versions` (`deck_id`,`id`);--> statement-breakpoint
CREATE TABLE `decks` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` text NOT NULL
);--> statement-breakpoint
CREATE TRIGGER `deck_versions_immutable_update`
BEFORE UPDATE ON `deck_versions`
BEGIN
  SELECT RAISE(ABORT, 'deck versions are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `deck_versions_immutable_delete`
BEFORE DELETE ON `deck_versions`
BEGIN
  SELECT RAISE(ABORT, 'deck versions are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `deck_entries_immutable_update`
BEFORE UPDATE ON `deck_entries`
BEGIN
  SELECT RAISE(ABORT, 'deck entries are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `deck_entries_immutable_delete`
BEFORE DELETE ON `deck_entries`
BEGIN
  SELECT RAISE(ABORT, 'deck entries are immutable');
END;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '8' WHERE `key` = 'schema_version';
