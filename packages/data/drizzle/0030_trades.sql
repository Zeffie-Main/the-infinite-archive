CREATE TABLE `trades` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`revision` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`sides_json` text NOT NULL,
	CONSTRAINT "trades_name_check" CHECK(length(trim("trades"."name")) BETWEEN 1 AND 100),
	CONSTRAINT "trades_revision_check" CHECK(typeof("trades"."revision") = 'integer' AND "trades"."revision" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "trades_sides_check" CHECK(json_valid("trades"."sides_json"))
);
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '30' WHERE `key` = 'schema_version';
