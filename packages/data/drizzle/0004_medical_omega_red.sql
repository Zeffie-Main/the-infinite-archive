ALTER TABLE `printings` ADD `set_name` text;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '5' WHERE `key` = 'schema_version';
