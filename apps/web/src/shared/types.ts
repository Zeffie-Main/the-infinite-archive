// Web-local wire and presentation types consumed across the feature
// modules. Canonical domain contracts that already exist in
// @mtg-tool/shared are re-exported here rather than duplicated.

import type {
  BackupStatusResponse,
  CardVersionFacts,
  CatalogExplorerFilter,
  CatalogStatusResponse,
  CollectionExplorerFilter,
  OperationState,
  PrintingTextFace,
} from "@mtg-tool/shared";
import type { CollectionComparisonPrice } from "../collection-price.js";
import type { Finish, LanguagePrintingGroup } from "../printing-groups.js";

export type SearchMatch = {
  oracleId: string;
  canonicalName: string;
  matchedName: string;
  matchKind: "primary" | "face" | "printed";
  cardKind?: string;
  printingId?: string;
  imageUri?: string;
  imageFace?: number;
  imageSize?: "small" | "normal";
  /** True only when the exact face has a cached small scan; grids fall back to normal. */
  smallImage?: boolean;
};

export type CardDirectoryItem = SearchMatch &
  Partial<CardVersionFacts> & {
    setCode?: string;
    priceMatch?: { printingId: string; finish: Finish; amount: string };
    printingCount?: number;
    printCount?: number;
    finishChoiceCount?: number;
    rarity?: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
  };

export type CardDirectoryPage = {
  offset: number;
  limit: number;
  totalCards: number;
  cards: CardDirectoryItem[];
  /** Digital platforms this catalog can list; absent or empty hides the Card versions filter. */
  digitalPlatforms?: Array<"arena" | "mtgo">;
};

export type SetMatch = {
  setCode: string;
  setName: string;
  printingCount: number;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: string };
  rarity?:
    | { state: "known"; value: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus" }
    | { state: "unknown"; reason: string };
};

export type SetDirectoryPage = {
  offset: number;
  limit: number;
  totalSets: number;
  sets: SetMatch[];
};

export type SetDirectorySort = "name" | "code" | "release" | "count";
export type CardDirectoryView = "list" | "grid";
export type CatalogFilter = CatalogExplorerFilter;

type Observation = {
  id: number;
  provider: string;
  basis: string;
  currency: string;
  condition: string | null;
  amount: { state: "known"; value: string } | { state: "unknown"; reason: string };
  availability: { state: "known"; available: boolean } | { state: "unknown"; reason: string };
  observedAt: string;
  ageSeconds: number | null;
  freshness: "fresh" | "stale" | "future" | "invalid";
  purchaseUri?: string;
  provenance: "verified" | "conflict" | "unverified";
};

export type ImageReference = {
  faceIndex: number;
  status: "missing" | "placeholder" | "lowres" | "highres_scan";
  smallUri: { state: "known"; value: string } | { state: "unknown"; reason: string };
  normalUri: { state: "known"; value: string } | { state: "unknown"; reason: string };
  provider: string;
  sourceSnapshotId: string;
};

export type Variant = Partial<CardVersionFacts> & {
  printingId: string;
  canonicalName: string;
  printedName: string;
  flavorName?: string;
  setCode: string;
  setName: string | null;
  collectorNumber: string;
  language: string;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: string };
  rarity:
    | { state: "known"; value: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus" }
    | { state: "unknown"; reason: string };
  games: string[];
  finish: Finish | null;
  eligible: boolean;
  exclusionReasons: string[];
  observations: Observation[];
  images: ImageReference[];
  textFaces: PrintingTextFace[];
  comparisonPrice:
    | { state: "known"; amount: string; observationId: number }
    | { state: "unknown"; reason: string; observationId: number }
    | { state: "missing" };
  isResolvedPrinting: boolean;
};

export type Printing = LanguagePrintingGroup<Variant>;

export type BrowserResult = {
  state: "resolved";
  card: Partial<CardVersionFacts> & { oracleId?: string; canonicalName: string; resolvedPrintingId?: string };
  filters: {
    comparison: { currency: string; provider: string; basis: string; condition: string | null };
    asOf: string;
  };
  variants: Variant[];
  coverage: {
    totalPrintings: number;
    totalVariants: number;
    eligibleVariants: number;
    knownComparisonPrices: number;
    unknownComparisonPrices: number;
    missingComparisonPrices: number;
    conflictingObservations: number;
    providers: Array<{
      provider: string;
      observations: number;
      knownAmounts: number;
      unknownAmounts: number;
      stale: number;
      bases: string[];
    }>;
  };
};

export type SetBrowserResult = {
  state: "resolved";
  set: { setCode: string; setName: string };
  scope: {
    game: "paper";
    languages: "english-default";
    alternateLanguages: "expanded-view";
    exactSetCode: true;
    order: "collector-number";
  };
  filters: {
    comparison: { currency: string; provider: string; basis: string; condition: string | null };
    asOf: string;
  };
  page: {
    offset: number;
    limit: number;
    totalPrintings: number;
    totalVariants: number;
    totalLanguages: number;
  };
  ownership: { state: "known"; owned: number; total: number } | { state: "no-collection" };
  leftOut: { total: number; unknown: number };
  variants: Variant[];
};

export type LoadState = "idle" | "loading" | "ready" | "error";

type ImportIssue = {
  severity: "warning" | "error";
  code: string;
  message: string;
  rowNumber?: number;
};

type ImportReviewRow = {
  rowNumber: number;
  state: "ambiguous" | "unresolved" | "invalid";
  name: string;
  quantity?: number;
  scryfallId?: string;
  setCode?: string;
  collectorNumber?: string;
  language?: string;
  finish?: Finish;
  issues: ImportIssue[];
  resolution?: {
    reason?: string;
    candidates?: Array<{
      printingId?: string;
      canonicalName: string;
      setCode?: string;
      collectorNumber?: string;
      language?: string;
    }>;
  };
};

export type ImportCorrection = { rowNumber: number; printingId: string };

// The compact import review's selected-printing projection. Catalog details are
// present only when the service selected a representative printing; an explicit
// correction or unavailable default keeps unknown fields absent instead of
// inventing a set, collector number, language, or finish.
type ImportSelectedPrintingRow = {
  rowNumber: number;
  name: string;
  quantity?: number;
  oracleId?: string;
  printingId?: string;
  selection: "default" | "explicit-correction";
  defaultPrinting?:
    | {
        state: "selected";
        policy: "catalog-representative-v1";
        requestedLanguage: string;
        printingId: string;
        setCode: string;
        collectorNumber: string;
        language: string;
        languageDefaulted: boolean;
      }
    | {
        state: "unavailable";
        policy: "catalog-representative-v1";
        reason: "oracle-identity-unknown" | "no-eligible-printing" | "language-not-supported" | "finish-not-supported";
        requestedLanguage: string;
        languageDefaulted: boolean;
        requestedFinish?: Finish;
      };
  language?: string;
  finish?: Finish;
  correction?: { rowNumber: number; printingId: string };
};

export type ImportPreview = {
  format: "generic-collection-csv" | "manabox-collection-csv";
  adapterVersion: string;
  sourceContentSha256: string;
  contentSha256: string;
  sourceBytes: number;
  state: "ready" | "needs-review" | "invalid";
  headers: string[];
  summary: {
    sourceRows: number;
    parsedQuantity: number;
    matchedRows: number;
    matchedQuantity: number;
    ambiguousRows: number;
    unresolvedRows: number;
    invalidRows: number;
    reviewQuantity: number;
  };
  issues: ImportIssue[];
  issueCount: number;
  hasErrors: boolean;
  hasWarnings: boolean;
  reviewRows: ImportReviewRow[];
  reviewRowCount: number;
  // Optional while older preview producers and authored fixtures remain valid.
  selectedPrintingRows?: ImportSelectedPrintingRow[];
  selectedPrintingRowCount?: number;
  expectedActiveSnapshotId: string | null;
  expectedCatalogReview?: import("@mtg-tool/shared").CatalogReviewBinding;
};

type NamedCollectionDestination =
  | { kind: "new"; proposedCollectionId: string; name: string }
  | { kind: "existing"; collectionId: string };

// The scoped named preview wraps the shared import preview together with the
// sealed destination review. Apply echoes this exact envelope back.
export type NamedImportPreview = {
  state: "ready" | "needs-review" | "invalid";
  destination: NamedCollectionDestination;
  destinationReviewFingerprint: string;
  expectedActiveSnapshotId: string | null;
  mode: "import-replace";
  preview: ImportPreview;
  expectedCatalogReview: import("@mtg-tool/shared").CatalogReviewBinding;
};

export type CollectionItem = {
  lotId: string;
  oracleId?: string;
  cardName: string;
  /** Printed flavor name shown above cardName when this exact card renames it. */
  displayName?: string;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  finish?: Finish;
  condition: string;
  language?: string;
  quantity: number;
  printingId?: string;
  imageUri?: string;
  imageFace?: number;
  imageSize?: "small" | "normal";
  purchasePriceAmount?: string;
  purchasePriceCurrency?: string;
  /** Current mark; null when the store predates the editable lot columns. */
  signed: boolean | null;
  proxy: boolean | null;
  altered: boolean | null;
  misprint: boolean | null;
  rarity?: "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
  comparisonPrice?: CollectionComparisonPrice;
  /** Present only with `group=card`: facts over every matching lot behind this card entry. */
  group?: {
    lots: number;
    /** Different printing and finish pairs among those lots. */
    versions: number;
    quantity: number;
    pricedQuantity: number;
    value: string | null;
  };
};

export type CollectionReview = {
  sourceNamespace: string;
  accentColor: string | null;
  coverImage: string | null;
  activeSnapshotId: string | null;
  previousSnapshotId: string | null;
  sourceKind: "import" | "manual" | null;
  totalLots: number;
  totalQuantity: number;
  matchingLots: number;
  matchingQuantity: number;
  /** Present only with `group=card`: the number of grouped card entries matching. */
  matchingCards?: number;
  currentValue:
    | { state: "known"; amount: string; currency: string; pricedLots: number; pricedQuantity: number }
    | { state: "unknown"; reason: string; pricedLots: number; pricedQuantity: number };
  offset: number;
  limit: number;
  items: CollectionItem[];
};

export type CollectionView = "list" | "grid";
export type CollectionSearchMode = "card" | "set";
export type CollectionSort = "name" | "set" | "collector-number" | "rarity" | "quantity" | "price";
export type CollectionSetSort = "release" | "name" | "code" | "count" | "completion" | "owned";

export type CollectionFilter = CollectionExplorerFilter;

export type CollectionSetProgress = {
  setCode: string;
  setName: string;
  releasedAt: { state: "known"; value: string } | { state: "unknown"; reason: "not-in-source" };
  totalCards: number;
  ownedCards: number;
  completionPercent: number;
};

export type CollectionSetProgressPage = {
  offset: number;
  limit: number;
  totalSets: number;
  sets: CollectionSetProgress[];
};

// The catalog maintenance surface is typed by the canonical shared wire contract
// so the browser cannot hold an unvalidated phase or counter.
export type CatalogMaintenance = CatalogStatusResponse;

export type BackupMaintenance = BackupStatusResponse;

export type MediaMaintenance = {
  cache: { configured: boolean };
  hydrate: {
    target?: { collectionId?: string; displayName: string; snapshotId: string | null };
    state: OperationState;
    startedAt?: string;
    completedAt?: string;
    error?: string;
    progress?: { completed: number; total: number };
    summary?: {
      targets: number;
      missing: number;
      unresolvedLots: number;
      printings: number;
      alreadyCached: number;
      stored: number;
      failed: number;
      bytesStored: number;
      cohortBytes: number;
    };
  };
};
