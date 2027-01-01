CREATE TABLE `printing_face_facts` (
	`printing_id` text NOT NULL,
	`face_index` integer NOT NULL,
	`printed_text` text,
	`printed_text_state` text NOT NULL,
	`printed_text_reason` text,
	`flavor_text` text,
	`flavor_text_state` text NOT NULL,
	`flavor_text_reason` text,
	`source_snapshot_id` text NOT NULL,
	PRIMARY KEY(`printing_id`, `face_index`),
	FOREIGN KEY (`printing_id`) REFERENCES `printings`(`printing_id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`source_snapshot_id`) REFERENCES `source_snapshots`(`id`) ON UPDATE cascade ON DELETE restrict,
	CONSTRAINT "printing_face_facts_face_index_check" CHECK("printing_face_facts"."face_index" >= 0 and "printing_face_facts"."face_index" <= 20),
	CONSTRAINT "printing_face_facts_printed_state_check" CHECK(("printing_face_facts"."printed_text_state" = 'known' and "printing_face_facts"."printed_text" is not null and "printing_face_facts"."printed_text_reason" is null)
        or ("printing_face_facts"."printed_text_state" = 'unknown' and "printing_face_facts"."printed_text" is null and "printing_face_facts"."printed_text_reason" is not null)),
	CONSTRAINT "printing_face_facts_flavor_state_check" CHECK(("printing_face_facts"."flavor_text_state" = 'known' and "printing_face_facts"."flavor_text" is not null and "printing_face_facts"."flavor_text_reason" is null)
        or ("printing_face_facts"."flavor_text_state" = 'unknown' and "printing_face_facts"."flavor_text" is null and "printing_face_facts"."flavor_text_reason" is not null)),
	CONSTRAINT "printing_face_facts_printed_reason_check" CHECK("printing_face_facts"."printed_text_reason" is null or "printing_face_facts"."printed_text_reason" in ('not-in-source', 'not-applicable', 'unresolved')),
	CONSTRAINT "printing_face_facts_flavor_reason_check" CHECK("printing_face_facts"."flavor_text_reason" is null or "printing_face_facts"."flavor_text_reason" in ('not-in-source', 'not-applicable', 'unresolved'))
);
--> statement-breakpoint
CREATE INDEX `printing_face_facts_snapshot_idx` ON `printing_face_facts` (`source_snapshot_id`);--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '12' WHERE `key` = 'schema_version';
