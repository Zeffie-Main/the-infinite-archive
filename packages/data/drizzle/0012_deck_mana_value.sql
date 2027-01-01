ALTER TABLE `oracle_cards` ADD COLUMN `mana_value` real;
--> statement-breakpoint
ALTER TABLE `oracle_cards` ADD COLUMN `mana_value_state` text NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE `oracle_cards` ADD COLUMN `mana_value_reason` text DEFAULT 'not-provided';
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '13' WHERE `key` = 'schema_version';
