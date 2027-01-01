ALTER TABLE `decks` ADD `deleting` integer DEFAULT 0 NOT NULL CHECK (`deleting` in (0, 1));--> statement-breakpoint
DROP TRIGGER `deck_entries_immutable_delete`;--> statement-breakpoint
DROP TRIGGER `deck_versions_immutable_delete`;--> statement-breakpoint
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
CREATE TRIGGER `deck_versions_immutable_delete`
BEFORE DELETE ON `deck_versions`
WHEN NOT EXISTS (
  SELECT 1 FROM `decks` d
  WHERE d.`id` = OLD.`deck_id` AND d.`deleting` = 1
)
BEGIN
  SELECT RAISE(ABORT, 'deck versions are immutable');
END;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '10' WHERE `key` = 'schema_version';
