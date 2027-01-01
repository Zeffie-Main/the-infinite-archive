ALTER TABLE `printings` ADD `promo` integer;--> statement-breakpoint
ALTER TABLE `printings` ADD `promo_types_json` text;--> statement-breakpoint
ALTER TABLE `printings` ADD `full_art` integer;--> statement-breakpoint
ALTER TABLE `printings` ADD `border_color` text;--> statement-breakpoint
ALTER TABLE `printings` ADD `frame_effects_json` text;--> statement-breakpoint
ALTER TABLE `printings` ADD `set_type` text;--> statement-breakpoint
ALTER TABLE `printings` ADD `variation` integer;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '24' WHERE `key` = 'schema_version';
