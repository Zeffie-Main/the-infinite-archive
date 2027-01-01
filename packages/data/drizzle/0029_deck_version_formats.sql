PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_deck_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`deck_id` text NOT NULL,
	`revision` integer NOT NULL,
	`previous_version_id` text,
	`created_at` text NOT NULL,
	`title` text NOT NULL,
	`format` text NOT NULL,
	`notes` text NOT NULL,
	`preferences_json` text NOT NULL,
	`tokens_json` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`deck_id`,`previous_version_id`) REFERENCES `deck_versions`(`deck_id`,`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "deck_versions_revision_check" CHECK("__new_deck_versions"."revision" > 0),
	CONSTRAINT "deck_versions_predecessor_check" CHECK(("__new_deck_versions"."revision" = 1 and "__new_deck_versions"."previous_version_id" is null)
        or ("__new_deck_versions"."revision" > 1 and "__new_deck_versions"."previous_version_id" is not null)),
	CONSTRAINT "deck_versions_format_check" CHECK(length("__new_deck_versions"."format") between 1 and 100 and "__new_deck_versions"."format" not glob '*[^a-z0-9-]*'),
	CONSTRAINT "deck_versions_title_check" CHECK(length(trim("__new_deck_versions"."title")) > 0)
);
--> statement-breakpoint
INSERT INTO `__new_deck_versions`(rowid, "id", "deck_id", "revision", "previous_version_id", "created_at", "title", "format", "notes", "preferences_json", "tokens_json") SELECT rowid, "id", "deck_id", "revision", "previous_version_id", "created_at", "title", "format", "notes", "preferences_json", "tokens_json" FROM `deck_versions` ORDER BY rowid;--> statement-breakpoint
-- This trigger reads deck_versions, which is absent during the rename below.
DROP TRIGGER `deck_entries_immutable_delete`;--> statement-breakpoint
DROP TABLE `deck_versions`;--> statement-breakpoint
ALTER TABLE `__new_deck_versions` RENAME TO `deck_versions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `deck_versions_deck_revision_unique` ON `deck_versions` (`deck_id`,`revision`);--> statement-breakpoint
CREATE UNIQUE INDEX `deck_versions_deck_id_unique` ON `deck_versions` (`deck_id`,`id`);--> statement-breakpoint
-- The rebuild drops the old table, so re-create its immutability triggers.
CREATE TRIGGER `deck_versions_immutable_update`
BEFORE UPDATE ON `deck_versions`
BEGIN
  SELECT RAISE(ABORT, 'deck versions are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `deck_versions_immutable_delete`
BEFORE DELETE ON `deck_versions`
WHEN NOT EXISTS (
  SELECT 1 FROM `decks` d
  WHERE d.`id` = OLD.`deck_id` AND d.`deleting` = 1
)
BEGIN
  SELECT RAISE(ABORT, 'deck versions are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `deck_entries_immutable_delete`
BEFORE DELETE ON `deck_entries`
WHEN NOT EXISTS (
  SELECT 1
  FROM `deck_versions` v
  JOIN `decks` d ON d.`id` = v.`deck_id`
  WHERE v.`id` = OLD.`version_id` AND d.`deleting` = 1
)
BEGIN
  SELECT RAISE(ABORT, 'deck entries are immutable');
END;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '29' WHERE `key` = 'schema_version';--> statement-breakpoint
-- Reject a rebuild that would orphan deck rows, inside the migration transaction.
CREATE TEMP TABLE `__fk_guard` (`n` integer NOT NULL CHECK (`n` = 0));--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('deck_versions');--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('deck_heads');--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('deck_entries');--> statement-breakpoint
INSERT INTO `__fk_guard` SELECT count(*) FROM pragma_foreign_key_check('deck_version_checks');--> statement-breakpoint
DROP TABLE `__fk_guard`;
