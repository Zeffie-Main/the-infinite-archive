CREATE TABLE `printing_images` (
	`printing_id` text NOT NULL,
	`face_index` integer NOT NULL,
	`image_status` text NOT NULL,
	`small_uri` text,
	`small_uri_state` text NOT NULL,
	`small_uri_reason` text,
	`normal_uri` text,
	`normal_uri_state` text NOT NULL,
	`normal_uri_reason` text,
	`source_snapshot_id` text NOT NULL,
	PRIMARY KEY(`printing_id`, `face_index`),
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "printing_images_face_index_check" CHECK("printing_images"."face_index" >= -1),
	CONSTRAINT "printing_images_status_check" CHECK("printing_images"."image_status" in ('missing', 'placeholder', 'lowres', 'highres_scan')),
	CONSTRAINT "printing_images_small_state_check" CHECK(("printing_images"."small_uri_state" = 'known' and "printing_images"."small_uri" is not null and "printing_images"."small_uri_reason" is null)
        or ("printing_images"."small_uri_state" = 'unknown' and "printing_images"."small_uri" is null and "printing_images"."small_uri_reason" is not null)),
	CONSTRAINT "printing_images_normal_state_check" CHECK(("printing_images"."normal_uri_state" = 'known' and "printing_images"."normal_uri" is not null and "printing_images"."normal_uri_reason" is null)
        or ("printing_images"."normal_uri_state" = 'unknown' and "printing_images"."normal_uri" is null and "printing_images"."normal_uri_reason" is not null))
);
--> statement-breakpoint
CREATE INDEX `printing_images_snapshot_idx` ON `printing_images` (`source_snapshot_id`);--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '4' WHERE `key` = 'schema_version';
