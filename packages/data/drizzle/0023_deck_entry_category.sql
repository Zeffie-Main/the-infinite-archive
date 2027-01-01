ALTER TABLE `deck_entries` ADD `category` text CONSTRAINT `deck_entries_category_check`
  CHECK (`category` IS NULL OR length(trim(`category`)) BETWEEN 1 AND 60);--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '23' WHERE `key` = 'schema_version';
