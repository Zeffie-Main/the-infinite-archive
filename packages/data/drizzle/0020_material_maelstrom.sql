ALTER TABLE `inventory_lots` ADD `merged_proxy_state` text;
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '20' WHERE `key` = 'schema_version';
