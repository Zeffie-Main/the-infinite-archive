ALTER TABLE `printings` ADD `rarity` text;--> statement-breakpoint
ALTER TABLE `printings` ADD `rarity_state` text NOT NULL DEFAULT 'unknown';--> statement-breakpoint
ALTER TABLE `printings` ADD `rarity_reason` text DEFAULT 'not-in-source';--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '7' WHERE `key` = 'schema_version';
