ALTER TABLE `deck_versions` ADD `tokens_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '25' WHERE `key` = 'schema_version';
