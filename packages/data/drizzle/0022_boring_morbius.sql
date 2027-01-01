ALTER TABLE `inventory_lots` ADD `signed` integer;--> statement-breakpoint
ALTER TABLE `inventory_lots` ADD `altered` integer;--> statement-breakpoint
ALTER TABLE `inventory_lots` ADD `misprint` integer;--> statement-breakpoint
UPDATE `inventory_lots`
SET `signed` = (
  SELECT CASE
    WHEN json_valid(row.raw_values_json) THEN CASE lower(trim(json_extract(row.raw_values_json, '$.signed')))
      WHEN 'true' THEN 1
      WHEN 'false' THEN 0
    END
  END
  FROM `import_rows` row
  WHERE row.batch_id = `inventory_lots`.`import_batch_id`
    AND row.row_ordinal = `inventory_lots`.`import_row_ordinal`
),
`altered` = (
  SELECT CASE
    WHEN json_valid(row.raw_values_json) THEN CASE lower(trim(json_extract(row.raw_values_json, '$.altered')))
      WHEN 'true' THEN 1
      WHEN 'false' THEN 0
    END
  END
  FROM `import_rows` row
  WHERE row.batch_id = `inventory_lots`.`import_batch_id`
    AND row.row_ordinal = `inventory_lots`.`import_row_ordinal`
),
`misprint` = (
  SELECT CASE
    WHEN json_valid(row.raw_values_json) THEN CASE lower(trim(json_extract(row.raw_values_json, '$.misprint')))
      WHEN 'true' THEN 1
      WHEN 'false' THEN 0
    END
  END
  FROM `import_rows` row
  WHERE row.batch_id = `inventory_lots`.`import_batch_id`
    AND row.row_ordinal = `inventory_lots`.`import_row_ordinal`
)
WHERE `import_batch_id` IS NOT NULL AND `import_row_ordinal` IS NOT NULL;--> statement-breakpoint
UPDATE `app_metadata` SET `value` = '22' WHERE `key` = 'schema_version';
