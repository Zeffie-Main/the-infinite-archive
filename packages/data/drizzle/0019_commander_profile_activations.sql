CREATE TABLE `commander_profile_activations` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`intent_json` text NOT NULL,
	`committed_date` text,
	`receipt` text,
	CONSTRAINT "commander_profile_activations_receipt_check" CHECK("commander_profile_activations"."receipt" is null or
        ("commander_profile_activations"."receipt" = 'not-applied' and "commander_profile_activations"."committed_date" is null) or
        ("commander_profile_activations"."receipt" in ('applied', 'already-applied') and "commander_profile_activations"."committed_date" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `commander_profile_activations_pending_idx` ON `commander_profile_activations` ((1)) WHERE "commander_profile_activations"."receipt" is null;
--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '19' WHERE `key` = 'schema_version';
