import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const appMetadata = sqliteTable("app_metadata", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Independent Oracle-level rules facts. No FK to the printing catalog: a rules
// refresh must neither add printings nor change the browsing snapshot.
export const commanderFactSnapshots = sqliteTable(
  "commander_fact_snapshots",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    feed: text("feed").notNull(),
    providerUpdatedAt: text("provider_updated_at").notNull(),
    retrievedAt: text("retrieved_at").notNull(),
    contentSha256: text("content_sha256").notNull(),
    sourceSchema: text("source_schema").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    factCount: integer("fact_count").notNull(),
    status: text("status").notNull(),
  },
  (table) => [
    uniqueIndex("commander_fact_snapshots_active_unique").on(table.status).where(sql`${table.status} = 'active'`),
    check("commander_fact_snapshots_schema_check", sql`${table.schemaVersion} = 1`),
    check("commander_fact_snapshots_count_check", sql`${table.factCount} > 0`),
    check("commander_fact_snapshots_status_check", sql`${table.status} in ('active', 'superseded')`),
  ],
);

export const commanderFacts = sqliteTable(
  "commander_facts",
  {
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => commanderFactSnapshots.id),
    oracleId: text("oracle_id").notNull(),
    englishName: text("english_name").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    factsJson: text("facts_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceSnapshotId, table.oracleId] }),
    index("commander_facts_name_idx").on(table.sourceSnapshotId, table.englishName),
    check("commander_facts_schema_check", sql`${table.schemaVersion} = 1`),
  ],
);

export const sourceSnapshots = sqliteTable(
  "source_snapshots",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    feed: text("feed").notNull(),
    providerUpdatedAt: text("provider_updated_at"),
    providerUpdatedState: text("provider_updated_state").notNull(),
    providerUpdatedReason: text("provider_updated_reason"),
    retrievedAt: text("retrieved_at").notNull(),
    contentSha256: text("content_sha256").notNull(),
    sourceSchema: text("source_schema").notNull(),
    status: text("status").notNull(),
  },
  (table) => [
    uniqueIndex("source_snapshots_active_feed_unique")
      .on(table.provider, table.feed)
      .where(sql`${table.status} = 'active'`),
    index("source_snapshots_feed_idx").on(table.provider, table.feed, table.retrievedAt),
    check("source_snapshots_status_check", sql`${table.status} in ('staging', 'active', 'failed', 'superseded')`),
    check(
      "source_snapshots_provider_time_state_check",
      sql`(${table.providerUpdatedState} = 'known' and ${table.providerUpdatedAt} is not null and ${table.providerUpdatedReason} is null)
        or (${table.providerUpdatedState} = 'unknown' and ${table.providerUpdatedAt} is null and ${table.providerUpdatedReason} is not null)`,
    ),
    check(
      "source_snapshots_hash_check",
      sql`length(${table.contentSha256}) = 64 and ${table.contentSha256} = lower(${table.contentSha256})`,
    ),
  ],
);

// Snapshot-level availability marker for the provider-neutral Commander catalog
// projection. Legacy catalog snapshots intentionally have no row here: absence
// means the legality facts were never staged and must not be inferred from the
// older catalog columns.
export const commanderCatalogFactSnapshots = sqliteTable(
  "commander_catalog_fact_snapshots",
  {
    sourceSnapshotId: text("source_snapshot_id")
      .primaryKey()
      .references(() => sourceSnapshots.id, { onDelete: "cascade", onUpdate: "cascade" }),
    schemaVersion: integer("schema_version").notNull(),
    factCount: integer("fact_count").notNull(),
  },
  (table) => [
    check("commander_catalog_fact_snapshots_schema_check", sql`${table.schemaVersion} = 1`),
    check("commander_catalog_fact_snapshots_count_check", sql`${table.factCount} >= 0`),
  ],
);

export const oracleCards = sqliteTable(
  "oracle_cards",
  {
    oracleId: text("oracle_id").primaryKey(),
    name: text("name").notNull(),
    layout: text("layout").notNull(),
    colorIdentityJson: text("color_identity_json").notNull(),
    manaValue: real("mana_value"),
    manaValueState: text("mana_value_state").notNull().default("unknown"),
    manaValueReason: text("mana_value_reason").default("not-provided"),
    schemaVersion: integer("schema_version").notNull(),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [index("oracle_cards_name_idx").on(table.name)],
);

// Immutable, snapshot-bound P2-02 catalog legality projections. The JSON value
// is validated against the shared versioned contract before staging activation
// and again when read; the relational keys prevent facts from crossing source
// snapshots or Oracle identities.
export const commanderCatalogFacts = sqliteTable(
  "commander_catalog_facts",
  {
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => commanderCatalogFactSnapshots.sourceSnapshotId, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    oracleId: text("oracle_id")
      .notNull()
      .references(() => oracleCards.oracleId, { onDelete: "restrict", onUpdate: "cascade" }),
    schemaVersion: integer("schema_version").notNull(),
    factsJson: text("facts_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sourceSnapshotId, table.oracleId] }),
    index("commander_catalog_facts_oracle_idx").on(table.oracleId),
    check("commander_catalog_facts_schema_check", sql`${table.schemaVersion} = 1`),
    check("commander_catalog_facts_json_check", sql`length(${table.factsJson}) > 0`),
  ],
);

const formatCheck = (format: AnySQLiteColumn) =>
  sql`length(${format}) between 1 and 100 and ${format} not glob '*[^a-z0-9-]*'`;

// Installed Commander rules profiles are immutable, catalog-bound artifacts.
// A replacement is a new row; only the per-format head may move. Database
// triggers added by the owning migration reject row updates and deletes.
export const commanderRulesProfiles = sqliteTable(
  "commander_rules_profiles",
  {
    profileId: text("profile_id").primaryKey(),
    schemaVersion: integer("schema_version").notNull(),
    format: text("format").notNull(),
    effectiveDate: text("effective_date").notNull(),
    artifactSha256: text("artifact_sha256").notNull(),
    catalogSourceSnapshotId: text("catalog_source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
    sourceArtifactJson: text("source_artifact_json").notNull(),
    installedArtifactJson: text("installed_artifact_json").notNull(),
    installedAt: text("installed_at").notNull(),
  },
  (table) => [
    index("commander_rules_profiles_effective_idx").on(table.format, table.effectiveDate),
    check("commander_rules_profiles_schema_check", sql`${table.schemaVersion} = 1`),
    check("commander_rules_profiles_format_check", formatCheck(table.format)),
    check(
      "commander_rules_profiles_hash_check",
      sql`length(${table.artifactSha256}) = 64 and ${table.artifactSha256} = lower(${table.artifactSha256})`,
    ),
    check(
      "commander_rules_profiles_json_check",
      sql`length(${table.sourceArtifactJson}) > 0 and length(${table.installedArtifactJson}) > 0`,
    ),
  ],
);

export const commanderRulesProfileHeads = sqliteTable(
  "commander_rules_profile_heads",
  {
    format: text("format").primaryKey(),
    profileId: text("profile_id")
      .notNull()
      .references(() => commanderRulesProfiles.profileId, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [check("commander_rules_profile_heads_format_check", formatCheck(table.format))],
);

export const commanderProfileActivations = sqliteTable(
  "commander_profile_activations",
  {
    attemptId: text("attempt_id").primaryKey().notNull(),
    intentJson: text("intent_json").notNull(),
    committedDate: text("committed_date"),
    receipt: text("receipt", { enum: ["applied", "already-applied", "not-applied"] }),
  },
  (table) => [
    uniqueIndex("commander_profile_activations_pending_idx").on(sql`(1)`).where(sql`${table.receipt} is null`),
    check(
      "commander_profile_activations_receipt_check",
      sql`${table.receipt} is null or
        (${table.receipt} = 'not-applied' and ${table.committedDate} is null) or
        (${table.receipt} in ('applied', 'already-applied') and ${table.committedDate} is not null)`,
    ),
  ],
);

export const cardFaces = sqliteTable(
  "card_faces",
  {
    oracleId: text("oracle_id")
      .notNull()
      .references(() => oracleCards.oracleId, { onDelete: "cascade", onUpdate: "cascade" }),
    faceIndex: integer("face_index").notNull(),
    name: text("name").notNull(),
    factsJson: text("facts_json").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.oracleId, table.faceIndex] }),
    index("card_faces_name_idx").on(table.name),
    check("card_faces_index_check", sql`${table.faceIndex} >= 0`),
  ],
);

export const oracleNameAliases = sqliteTable(
  "oracle_name_aliases",
  {
    oracleId: text("oracle_id")
      .notNull()
      .references(() => oracleCards.oracleId, { onDelete: "cascade", onUpdate: "cascade" }),
    aliasKind: text("alias_kind").notNull(),
    faceIndex: integer("face_index").notNull(),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.oracleId, table.aliasKind, table.faceIndex] }),
    index("oracle_name_aliases_normalized_idx").on(table.normalizedName),
    check(
      "oracle_name_aliases_kind_check",
      sql`(${table.aliasKind} = 'primary' and ${table.faceIndex} = -1)
        or (${table.aliasKind} = 'face' and ${table.faceIndex} >= 0)`,
    ),
    check("oracle_name_aliases_normalized_check", sql`length(${table.normalizedName}) > 0`),
  ],
);

export const printings = sqliteTable(
  "printings",
  {
    printingId: text("printing_id").primaryKey(),
    oracleId: text("oracle_id").references(() => oracleCards.oracleId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    oracleIdState: text("oracle_id_state").notNull(),
    oracleIdReason: text("oracle_id_reason"),
    name: text("name").notNull(),
    // Scryfall flavor_name: the name printed on this exact card when it differs
    // from the Oracle name (e.g. The Banyan Tree is a printing of The Great Henge).
    flavorName: text("flavor_name"),
    setCode: text("set_code").notNull(),
    setName: text("set_name"),
    collectorNumber: text("collector_number").notNull(),
    language: text("language").notNull(),
    releasedAt: text("released_at"),
    releasedAtState: text("released_at_state").notNull(),
    releasedAtReason: text("released_at_reason"),
    rarity: text("rarity"),
    rarityState: text("rarity_state").notNull().default("unknown"),
    rarityReason: text("rarity_reason").default("not-in-source"),
    gamesJson: text("games_json").notNull(),
    // Scryfall printing-kind flags (#1106). NULL means unknown (older snapshot or
    // the feed row omitted it), never false/empty; arrays are JSON text.
    promo: integer("promo"),
    promoTypesJson: text("promo_types_json"),
    fullArt: integer("full_art"),
    borderColor: text("border_color"),
    frameEffectsJson: text("frame_effects_json"),
    setType: text("set_type"),
    variation: integer("variation"),
    schemaVersion: integer("schema_version").notNull(),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    index("printings_oracle_idx").on(table.oracleId),
    uniqueIndex("printings_printing_oracle_unique").on(table.printingId, table.oracleId),
    index("printings_set_collector_language_idx").on(table.setCode, table.collectorNumber, table.language),
    check(
      "printings_oracle_state_check",
      sql`(${table.oracleIdState} = 'known' and ${table.oracleId} is not null and ${table.oracleIdReason} is null)
        or (${table.oracleIdState} = 'unknown' and ${table.oracleId} is null and ${table.oracleIdReason} is not null)`,
    ),
    check(
      "printings_release_state_check",
      sql`(${table.releasedAtState} = 'known' and ${table.releasedAt} is not null and ${table.releasedAtReason} is null)
        or (${table.releasedAtState} = 'unknown' and ${table.releasedAt} is null and ${table.releasedAtReason} is not null)`,
    ),
  ],
);

export const printingNameAliases = sqliteTable(
  "printing_name_aliases",
  {
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.printingId, { onDelete: "cascade", onUpdate: "cascade" }),
    // 'printed' keeps the existing printed/foreign name; 'flavor' adds the name
    // printed on this exact card. A card face can own its own flavor name.
    aliasKind: text("alias_kind").notNull().default("printed"),
    faceIndex: integer("face_index").notNull().default(-1),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    language: text("language").notNull(),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.printingId, table.aliasKind, table.faceIndex] }),
    index("printing_name_aliases_normalized_idx").on(table.normalizedName),
    check("printing_name_aliases_normalized_check", sql`length(${table.normalizedName}) > 0`),
    check(
      "printing_name_aliases_kind_check",
      sql`(${table.aliasKind} = 'printed' and ${table.faceIndex} = -1)
        or (${table.aliasKind} = 'flavor' and ${table.faceIndex} >= -1)`,
    ),
  ],
);

export const cardRelations = sqliteTable(
  "card_relations",
  {
    sourcePrintingId: text("source_printing_id")
      .notNull()
      .references(() => printings.printingId, { onDelete: "cascade", onUpdate: "cascade" }),
    relatedScryfallId: text("related_scryfall_id").notNull(),
    component: text("component").notNull(),
    relatedName: text("related_name").notNull(),
    relatedNormalizedName: text("related_normalized_name").notNull(),
    relatedTypeLine: text("related_type_line"),
    relatedUri: text("related_uri"),
    relatedPrintingId: text("related_printing_id").references(() => printings.printingId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    resolutionState: text("resolution_state").notNull(),
    resolutionReason: text("resolution_reason"),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    primaryKey({
      columns: [table.sourcePrintingId, table.relatedScryfallId, table.component],
    }),
    index("card_relations_related_idx").on(table.relatedScryfallId),
    index("card_relations_source_idx").on(table.sourcePrintingId),
    index("card_relations_related_name_idx").on(table.relatedNormalizedName),
    check("card_relations_component_check", sql`length(${table.component}) > 0`),
    check("card_relations_related_name_check", sql`length(${table.relatedNormalizedName}) > 0`),
    check(
      "card_relations_resolution_check",
      sql`(${table.resolutionState} = 'resolved' and ${table.relatedPrintingId} is not null and ${table.resolutionReason} is null)
        or (${table.resolutionState} = 'unresolved' and ${table.relatedPrintingId} is null and ${table.resolutionReason} is not null)`,
    ),
  ],
);

export const printingFinishes = sqliteTable(
  "printing_finishes",
  {
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.printingId, { onDelete: "cascade", onUpdate: "cascade" }),
    finish: text("finish").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.printingId, table.finish] }),
    check("printing_finishes_finish_check", sql`${table.finish} in ('nonfoil', 'foil', 'etched')`),
  ],
);

export const printingImages = sqliteTable(
  "printing_images",
  {
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.printingId, { onDelete: "cascade", onUpdate: "cascade" }),
    faceIndex: integer("face_index").notNull(),
    imageStatus: text("image_status").notNull(),
    smallUri: text("small_uri"),
    smallUriState: text("small_uri_state").notNull(),
    smallUriReason: text("small_uri_reason"),
    normalUri: text("normal_uri"),
    normalUriState: text("normal_uri_state").notNull(),
    normalUriReason: text("normal_uri_reason"),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.printingId, table.faceIndex] }),
    index("printing_images_snapshot_idx").on(table.sourceSnapshotId),
    check("printing_images_face_index_check", sql`${table.faceIndex} >= -1`),
    check(
      "printing_images_status_check",
      sql`${table.imageStatus} in ('missing', 'placeholder', 'lowres', 'highres_scan')`,
    ),
    check(
      "printing_images_small_state_check",
      sql`(${table.smallUriState} = 'known' and ${table.smallUri} is not null and ${table.smallUriReason} is null)
        or (${table.smallUriState} = 'unknown' and ${table.smallUri} is null and ${table.smallUriReason} is not null)`,
    ),
    check(
      "printing_images_normal_state_check",
      sql`(${table.normalUriState} = 'known' and ${table.normalUri} is not null and ${table.normalUriReason} is null)
        or (${table.normalUriState} = 'unknown' and ${table.normalUri} is null and ${table.normalUriReason} is not null)`,
    ),
  ],
);

export const priceObservations = sqliteTable(
  "price_observations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    printingId: text("printing_id").notNull(),
    finish: text("finish").notNull(),
    condition: text("condition"),
    currency: text("currency"),
    amountText: text("amount_text"),
    amountState: text("amount_state").notNull(),
    amountReason: text("amount_reason"),
    provider: text("provider").notNull(),
    basis: text("basis").notNull(),
    providerItemId: text("provider_item_id"),
    purchaseUri: text("purchase_uri"),
    availabilityState: text("availability_state").notNull(),
    available: integer("available", { mode: "boolean" }),
    availabilityReason: text("availability_reason"),
    observedAt: text("observed_at").notNull(),
    sourceSnapshotId: text("source_snapshot_id").references(() => sourceSnapshots.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
  },
  (table) => [
    foreignKey({
      name: "price_observations_printing_finish_fk",
      columns: [table.printingId, table.finish],
      foreignColumns: [printingFinishes.printingId, printingFinishes.finish],
    })
      .onDelete("cascade")
      .onUpdate("cascade"),
    index("price_observations_lookup_idx").on(
      table.printingId,
      table.finish,
      table.currency,
      table.provider,
      table.observedAt,
    ),
    check(
      "price_observations_amount_state_check",
      sql`(${table.amountState} = 'known' and ${table.amountText} is not null and ${table.currency} is not null and ${table.amountReason} is null)
        or (${table.amountState} = 'unknown' and ${table.amountText} is null and ${table.amountReason} is not null)`,
    ),
    check(
      "price_observations_availability_state_check",
      sql`(${table.availabilityState} = 'known' and ${table.available} is not null and ${table.availabilityReason} is null)
        or (${table.availabilityState} = 'unknown' and ${table.available} is null and ${table.availabilityReason} is not null)`,
    ),
  ],
);

export const importBatches = sqliteTable(
  "import_batches",
  {
    id: text("id").primaryKey(),
    sourceNamespace: text("source_namespace").notNull(),
    contentSha256: text("content_sha256").notNull(),
    sourceContentSha256: text("source_content_sha256"),
    adapterVersion: text("adapter_version").notNull(),
    status: text("status").notNull(),
    createdAt: text("created_at").notNull(),
    appliedAt: text("applied_at"),
  },
  (table) => [
    index("import_batches_source_hash_idx").on(table.sourceNamespace, table.contentSha256),
    check(
      "import_batches_status_check",
      sql`${table.status} in ('preview', 'applied', 'incomplete', 'rejected', 'reversed')`,
    ),
    check(
      "import_batches_hash_check",
      sql`length(${table.contentSha256}) = 64 and ${table.contentSha256} = lower(${table.contentSha256})`,
    ),
  ],
);

export const importRows = sqliteTable(
  "import_rows",
  {
    batchId: text("batch_id")
      .notNull()
      .references(() => importBatches.id, { onDelete: "cascade", onUpdate: "cascade" }),
    rowOrdinal: integer("row_ordinal").notNull(),
    rawValuesJson: text("raw_values_json").notNull(),
    resolutionState: text("resolution_state").notNull(),
    resolutionJson: text("resolution_json").notNull(),
    resolvedOracleId: text("resolved_oracle_id").references(() => oracleCards.oracleId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    resolvedPrintingId: text("resolved_printing_id").references(() => printings.printingId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
  },
  (table) => [
    foreignKey({
      name: "import_rows_printing_oracle_fk",
      columns: [table.resolvedPrintingId, table.resolvedOracleId],
      foreignColumns: [printings.printingId, printings.oracleId],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    primaryKey({ columns: [table.batchId, table.rowOrdinal] }),
    check("import_rows_ordinal_check", sql`${table.rowOrdinal} > 0`),
    check(
      "import_rows_resolution_state_check",
      sql`${table.resolutionState} in ('matched', 'ambiguous', 'invalid', 'unresolved')`,
    ),
  ],
);

export const inventoryLots = sqliteTable(
  "inventory_lots",
  {
    id: text("id").primaryKey(),
    oracleId: text("oracle_id").references(() => oracleCards.oracleId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    printingId: text("printing_id").references(() => printings.printingId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    finish: text("finish"),
    condition: text("condition").notNull(),
    language: text("language"),
    quantity: integer("quantity").notNull(),
    sourceKind: text("source_kind").notNull(),
    sourceNamespace: text("source_namespace").notNull(),
    importBatchId: text("import_batch_id"),
    importRowOrdinal: integer("import_row_ordinal"),
    purchasePriceAmount: text("purchase_price_amount"),
    purchasePriceCurrency: text("purchase_price_currency"),
    acquiredAt: text("acquired_at"),
    createdAt: text("created_at").notNull(),
    mergedProxyState: text("merged_proxy_state", { enum: ["true", "false", "unknown"] }),
    signed: integer("signed", { mode: "boolean" }),
    altered: integer("altered", { mode: "boolean" }),
    misprint: integer("misprint", { mode: "boolean" }),
  },
  (table) => [
    foreignKey({
      name: "inventory_lots_printing_oracle_fk",
      columns: [table.printingId, table.oracleId],
      foreignColumns: [printings.printingId, printings.oracleId],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    foreignKey({
      name: "inventory_lots_printing_finish_fk",
      columns: [table.printingId, table.finish],
      foreignColumns: [printingFinishes.printingId, printingFinishes.finish],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    foreignKey({
      name: "inventory_lots_import_row_fk",
      columns: [table.importBatchId, table.importRowOrdinal],
      foreignColumns: [importRows.batchId, importRows.rowOrdinal],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    index("inventory_lots_oracle_idx").on(table.oracleId),
    index("inventory_lots_printing_idx").on(table.printingId),
    index("inventory_lots_source_idx").on(table.sourceNamespace),
    check("inventory_lots_quantity_check", sql`${table.quantity} > 0`),
    check(
      "inventory_lots_finish_check",
      sql`${table.finish} is null or ${table.finish} in ('nonfoil', 'foil', 'etched')`,
    ),
    check("inventory_lots_identity_check", sql`${table.oracleId} is not null or ${table.printingId} is not null`),
    check(
      "inventory_lots_import_provenance_check",
      sql`(${table.sourceKind} = 'manual' and ${table.importBatchId} is null and ${table.importRowOrdinal} is null)
        or (${table.sourceKind} = 'import' and ${table.importBatchId} is not null and ${table.importRowOrdinal} is not null)`,
    ),
    check(
      "inventory_lots_purchase_price_check",
      sql`(${table.purchasePriceAmount} is null and ${table.purchasePriceCurrency} is null)
        or (${table.purchasePriceAmount} is not null and ${table.purchasePriceCurrency} is not null)`,
    ),
    check("inventory_lots_source_kind_check", sql`${table.sourceKind} in ('import', 'manual')`),
  ],
);

export const collectionSources = sqliteTable(
  "collection_sources",
  {
    namespace: text("namespace").primaryKey(),
    sourceKind: text("source_kind").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    check("collection_sources_namespace_check", sql`length(trim(${table.namespace})) > 0`),
    check("collection_sources_kind_check", sql`${table.sourceKind} in ('import', 'manual')`),
  ],
);

export const collectionSnapshots = sqliteTable(
  "collection_snapshots",
  {
    id: text("id").primaryKey(),
    sourceNamespace: text("source_namespace")
      .notNull()
      .references(() => collectionSources.namespace, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
    previousSnapshotId: text("previous_snapshot_id").references((): AnySQLiteColumn => collectionSnapshots.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    importBatchId: text("import_batch_id").references(() => importBatches.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    operation: text("operation").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("collection_snapshots_source_idx").on(table.sourceNamespace, table.createdAt),
    check(
      "collection_snapshots_operation_check",
      sql`(${table.operation} = 'import-replace' and ${table.importBatchId} is not null)
        or (${table.operation} = 'manual-edit' and ${table.importBatchId} is null)`,
    ),
  ],
);

export const collectionSourceHeads = sqliteTable(
  "collection_source_heads",
  {
    sourceNamespace: text("source_namespace")
      .primaryKey()
      .references(() => collectionSources.namespace, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    activeSnapshotId: text("active_snapshot_id")
      .notNull()
      .references(() => collectionSnapshots.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
  },
  (table) => [index("collection_source_heads_snapshot_idx").on(table.activeSnapshotId)],
);

export const collectionSnapshotLots = sqliteTable(
  "collection_snapshot_lots",
  {
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => collectionSnapshots.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    inventoryLotId: text("inventory_lot_id")
      .notNull()
      .references(() => inventoryLots.id, {
        onDelete: "restrict",
        onUpdate: "cascade",
      }),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.inventoryLotId] }),
    index("collection_snapshot_lots_inventory_idx").on(table.inventoryLotId),
  ],
);

export const decks = sqliteTable(
  "decks",
  {
    id: text("id").primaryKey(),
    createdAt: text("created_at").notNull(),
    deleting: integer("deleting").notNull().default(0),
  },
  (table) => [check("decks_deleting_check", sql`${table.deleting} in (0, 1)`)],
);

export const deckVersions = sqliteTable(
  "deck_versions",
  {
    id: text("id").primaryKey(),
    deckId: text("deck_id")
      .notNull()
      .references(() => decks.id, { onDelete: "restrict", onUpdate: "cascade" }),
    revision: integer("revision").notNull(),
    previousVersionId: text("previous_version_id"),
    createdAt: text("created_at").notNull(),
    title: text("title").notNull(),
    format: text("format").notNull(),
    notes: text("notes").notNull(),
    preferencesJson: text("preferences_json").notNull(),
    tokensJson: text("tokens_json").notNull().default("[]"),
  },
  (table) => [
    uniqueIndex("deck_versions_deck_revision_unique").on(table.deckId, table.revision),
    uniqueIndex("deck_versions_deck_id_unique").on(table.deckId, table.id),
    foreignKey({
      name: "deck_versions_predecessor_fk",
      columns: [table.deckId, table.previousVersionId],
      foreignColumns: [table.deckId, table.id],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    check("deck_versions_revision_check", sql`${table.revision} > 0`),
    check(
      "deck_versions_predecessor_check",
      sql`(${table.revision} = 1 and ${table.previousVersionId} is null)
        or (${table.revision} > 1 and ${table.previousVersionId} is not null)`,
    ),
    check("deck_versions_format_check", formatCheck(table.format)),
    check("deck_versions_title_check", sql`length(trim(${table.title})) > 0`),
  ],
);

export const deckVersionChecks = sqliteTable(
  "deck_version_checks",
  {
    deckId: text("deck_id").notNull(),
    versionId: text("version_id").notNull(),
    validationJson: text("validation_json"),
    validatedAt: text("validated_at"),
    validationIdentity: text("validation_identity"),
    bracketJson: text("bracket_json"),
    bracketAt: text("bracket_at"),
    bracketIdentity: text("bracket_identity"),
    bracketSpellbookAttempted: integer("bracket_spellbook_attempted", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.deckId, table.versionId] }),
    foreignKey({
      columns: [table.deckId, table.versionId],
      foreignColumns: [deckVersions.deckId, deckVersions.id],
    }).onDelete("cascade"),
  ],
);

export const trades = sqliteTable(
  "trades",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    revision: integer("revision").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    sidesJson: text("sides_json").notNull(),
  },
  (table) => [
    check("trades_name_check", sql`length(trim(${table.name})) BETWEEN 1 AND 100`),
    check(
      "trades_revision_check",
      sql`typeof(${table.revision}) = 'integer' AND ${table.revision} BETWEEN 0 AND 9007199254740991`,
    ),
    check("trades_sides_check", sql`json_valid(${table.sidesJson})`),
  ],
);

export const deckHeads = sqliteTable(
  "deck_heads",
  {
    deckId: text("deck_id")
      .primaryKey()
      .references(() => decks.id, { onDelete: "cascade", onUpdate: "cascade" }),
    activeVersionId: text("active_version_id").notNull(),
  },
  (table) => [
    foreignKey({
      name: "deck_heads_active_version_fk",
      columns: [table.deckId, table.activeVersionId],
      foreignColumns: [deckVersions.deckId, deckVersions.id],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    index("deck_heads_active_version_idx").on(table.activeVersionId),
  ],
);

export const deckEntries = sqliteTable(
  "deck_entries",
  {
    versionId: text("version_id")
      .notNull()
      .references(() => deckVersions.id, { onDelete: "restrict", onUpdate: "cascade" }),
    entryId: text("entry_id").notNull(),
    board: text("board").notNull(),
    quantity: integer("quantity").notNull(),
    name: text("name").notNull(),
    identityState: text("identity_state").notNull(),
    oracleId: text("oracle_id").references(() => oracleCards.oracleId, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    unresolvedId: text("unresolved_id"),
    unknownReason: text("unknown_reason"),
    unknownDetail: text("unknown_detail"),
    printingState: text("printing_state").notNull(),
    category: text("category"),
    printingId: text("printing_id"),
    finishState: text("finish_state"),
    finish: text("finish"),
  },
  (table) => [
    primaryKey({ columns: [table.versionId, table.entryId] }),
    foreignKey({
      name: "deck_entries_printing_oracle_fk",
      columns: [table.printingId, table.oracleId],
      foreignColumns: [printings.printingId, printings.oracleId],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    foreignKey({
      name: "deck_entries_printing_finish_fk",
      columns: [table.printingId, table.finish],
      foreignColumns: [printingFinishes.printingId, printingFinishes.finish],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    index("deck_entries_version_board_idx").on(table.versionId, table.board),
    index("deck_entries_oracle_idx").on(table.oracleId),
    index("deck_entries_printing_idx").on(table.printingId),
    check(
      "deck_entries_board_check",
      sql`${table.board} in ('commander', 'mainboard', 'sideboard', 'companion', 'considering', 'maybeboard')`,
    ),
    check("deck_entries_quantity_check", sql`${table.quantity} > 0`),
    check("deck_entries_name_check", sql`length(trim(${table.name})) > 0`),
    check(
      "deck_entries_category_check",
      sql`${table.category} is null or length(trim(${table.category})) between 1 and 60`,
    ),
    check(
      "deck_entries_identity_check",
      sql`(${table.identityState} = 'known' and ${table.oracleId} is not null and ${table.unresolvedId} is null and ${table.unknownReason} is null and ${table.unknownDetail} is null)
        or (${table.identityState} = 'unknown' and ${table.oracleId} is null and ${table.unresolvedId} is not null and ${table.unknownReason} is not null)`,
    ),
    check(
      "deck_entries_printing_check",
      sql`(${table.printingState} = 'unlocked' and ${table.printingId} is null and ${table.finishState} is null and ${table.finish} is null)
        or (${table.identityState} = 'known' and ${table.printingState} = 'printing' and ${table.printingId} is not null and ${table.finishState} = 'any' and ${table.finish} is null)
        or (${table.identityState} = 'known' and ${table.printingState} = 'printing' and ${table.printingId} is not null and ${table.finishState} = 'exact' and ${table.finish} in ('nonfoil', 'foil', 'etched'))`,
    ),
  ],
);

// Per-deck presentation metadata (exact artwork reference) stored outside the
// immutable deck version history. It is a single nullable `{printingId, faceIndex}`
// pair that cascades with permanent deck deletion and never affects legality,
// ownership, allocation, export, or deck comparisons.
export const deckPresentations = sqliteTable(
  "deck_presentations",
  {
    deckId: text("deck_id")
      .primaryKey()
      .references(() => decks.id, { onDelete: "cascade", onUpdate: "cascade" }),
    artworkPrintingId: text("artwork_printing_id"),
    artworkFaceIndex: integer("artwork_face_index"),
  },
  (table) => [
    foreignKey({
      name: "deck_presentations_artwork_fk",
      columns: [table.artworkPrintingId, table.artworkFaceIndex],
      foreignColumns: [printingImages.printingId, printingImages.faceIndex],
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
    check(
      "deck_presentations_artwork_check",
      sql`(${table.artworkPrintingId} is null and ${table.artworkFaceIndex} is null)
        or (${table.artworkPrintingId} is not null and ${table.artworkFaceIndex} is not null
          and ${table.artworkFaceIndex} >= -1 and ${table.artworkFaceIndex} <= 20)`,
    ),
  ],
);

// Exact-printing logical-face printed/flavor text facts (D078). Oracle rules text
// stays on card_faces; these rows hold only the printing/language-specific text.
// A known fact stores a non-null value (empty string is known); an unknown fact
// stores a null value and a supported reason.
export const printingFaceFacts = sqliteTable(
  "printing_face_facts",
  {
    printingId: text("printing_id")
      .notNull()
      .references(() => printings.printingId, { onDelete: "cascade", onUpdate: "cascade" }),
    faceIndex: integer("face_index").notNull(),
    printedText: text("printed_text"),
    printedTextState: text("printed_text_state").notNull(),
    printedTextReason: text("printed_text_reason"),
    flavorText: text("flavor_text"),
    flavorTextState: text("flavor_text_state").notNull(),
    flavorTextReason: text("flavor_text_reason"),
    sourceSnapshotId: text("source_snapshot_id")
      .notNull()
      .references(() => sourceSnapshots.id, { onDelete: "restrict", onUpdate: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.printingId, table.faceIndex] }),
    index("printing_face_facts_snapshot_idx").on(table.sourceSnapshotId),
    check("printing_face_facts_face_index_check", sql`${table.faceIndex} >= 0 and ${table.faceIndex} <= 20`),
    check(
      "printing_face_facts_printed_state_check",
      sql`(${table.printedTextState} = 'known' and ${table.printedText} is not null and ${table.printedTextReason} is null)
        or (${table.printedTextState} = 'unknown' and ${table.printedText} is null and ${table.printedTextReason} is not null)`,
    ),
    check(
      "printing_face_facts_flavor_state_check",
      sql`(${table.flavorTextState} = 'known' and ${table.flavorText} is not null and ${table.flavorTextReason} is null)
        or (${table.flavorTextState} = 'unknown' and ${table.flavorText} is null and ${table.flavorTextReason} is not null)`,
    ),
    check(
      "printing_face_facts_printed_reason_check",
      sql`${table.printedTextReason} is null or ${table.printedTextReason} in ('not-in-source', 'not-applicable', 'unresolved')`,
    ),
    check(
      "printing_face_facts_flavor_reason_check",
      sql`${table.flavorTextReason} is null or ${table.flavorTextReason} in ('not-in-source', 'not-applicable', 'unresolved')`,
    ),
  ],
);
