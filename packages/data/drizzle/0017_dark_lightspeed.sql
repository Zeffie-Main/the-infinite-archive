DROP INDEX IF EXISTS `import_batches_source_hash_unique`;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `import_batches_source_hash_idx` ON `import_batches` (`source_namespace`,`content_sha256`);
--> statement-breakpoint
UPDATE app_metadata SET value = '17' WHERE key = 'schema_version';