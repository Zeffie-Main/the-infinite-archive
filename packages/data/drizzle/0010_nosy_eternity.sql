CREATE TABLE `deck_presentations` (
	`deck_id` text PRIMARY KEY NOT NULL,
	`artwork_printing_id` text,
	`artwork_face_index` integer,
	FOREIGN KEY (`deck_id`) REFERENCES `decks`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`artwork_printing_id`,`artwork_face_index`) REFERENCES `printing_images`(`printing_id`,`face_index`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "deck_presentations_artwork_check" CHECK(("deck_presentations"."artwork_printing_id" is null and "deck_presentations"."artwork_face_index" is null)
        or ("deck_presentations"."artwork_printing_id" is not null and "deck_presentations"."artwork_face_index" is not null
          and "deck_presentations"."artwork_face_index" >= -1 and "deck_presentations"."artwork_face_index" <= 20))
);--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '11' WHERE `key` = 'schema_version';
