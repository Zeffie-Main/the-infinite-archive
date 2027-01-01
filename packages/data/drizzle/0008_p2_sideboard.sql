PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_deck_entries` (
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
	CONSTRAINT "deck_entries_board_check" CHECK("__new_deck_entries"."board" in ('commander', 'mainboard', 'sideboard', 'companion', 'considering', 'maybeboard')),
	CONSTRAINT "deck_entries_quantity_check" CHECK("__new_deck_entries"."quantity" > 0),
	CONSTRAINT "deck_entries_name_check" CHECK(length(trim("__new_deck_entries"."name")) > 0),
	CONSTRAINT "deck_entries_identity_check" CHECK(("__new_deck_entries"."identity_state" = 'known' and "__new_deck_entries"."oracle_id" is not null and "__new_deck_entries"."unresolved_id" is null and "__new_deck_entries"."unknown_reason" is null and "__new_deck_entries"."unknown_detail" is null)
        or ("__new_deck_entries"."identity_state" = 'unknown' and "__new_deck_entries"."oracle_id" is null and "__new_deck_entries"."unresolved_id" is not null and "__new_deck_entries"."unknown_reason" is not null)),
	CONSTRAINT "deck_entries_printing_check" CHECK(("__new_deck_entries"."printing_state" = 'unlocked' and "__new_deck_entries"."printing_id" is null and "__new_deck_entries"."finish_state" is null and "__new_deck_entries"."finish" is null)
        or ("__new_deck_entries"."identity_state" = 'known' and "__new_deck_entries"."printing_state" = 'printing' and "__new_deck_entries"."printing_id" is not null and "__new_deck_entries"."finish_state" = 'any' and "__new_deck_entries"."finish" is null)
        or ("__new_deck_entries"."identity_state" = 'known' and "__new_deck_entries"."printing_state" = 'printing' and "__new_deck_entries"."printing_id" is not null and "__new_deck_entries"."finish_state" = 'exact' and "__new_deck_entries"."finish" in ('nonfoil', 'foil', 'etched')))
);
--> statement-breakpoint
INSERT INTO `__new_deck_entries`("version_id", "entry_id", "board", "quantity", "name", "identity_state", "oracle_id", "unresolved_id", "unknown_reason", "unknown_detail", "printing_state", "printing_id", "finish_state", "finish") SELECT "version_id", "entry_id", "board", "quantity", "name", "identity_state", "oracle_id", "unresolved_id", "unknown_reason", "unknown_detail", "printing_state", "printing_id", "finish_state", "finish" FROM `deck_entries`;--> statement-breakpoint
DROP TABLE `deck_entries`;--> statement-breakpoint
ALTER TABLE `__new_deck_entries` RENAME TO `deck_entries`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `deck_entries_version_board_idx` ON `deck_entries` (`version_id`,`board`);--> statement-breakpoint
CREATE INDEX `deck_entries_oracle_idx` ON `deck_entries` (`oracle_id`);--> statement-breakpoint
CREATE INDEX `deck_entries_printing_idx` ON `deck_entries` (`printing_id`);
--> statement-breakpoint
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
UPDATE `app_metadata` SET `value` = '9' WHERE `key` = 'schema_version';
