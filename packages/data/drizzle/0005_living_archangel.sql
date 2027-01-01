ALTER TABLE `import_batches` ADD `source_content_sha256` text;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '6' WHERE `key` = 'schema_version';
