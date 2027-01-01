import { compareDecimalStrings, type DatabaseConnection, getWantedPrices, sharpPictureFirst } from "@mtg-tool/data";
import type { Finish } from "@mtg-tool/shared";

/**
 * Default printing for generated decks (#1009): the most recent
 * "basic" printing, Archidekt-style. Promo, full-art, borderless or non-black
 * border, alternate frame treatment, Secret Lair, Universes Beyond and
 * novelty/memorabilia set types are skipped. `null` means the card data does
 * not know the fact (never "false").
 */
export interface PrintingCandidate {
  printingId: string;
  setCode: string;
  collectorNumber: string;
  releasedAt: string | null;
  promo: boolean | null;
  promoTypes: string[] | null;
  fullArt: boolean | null;
  borderColor: string | null;
  frameEffects: string[] | null;
  setType: string | null;
  /** Its picture is a high-resolution scan. */
  sharp: boolean;
}

type DefaultPrintingOutcome = "plain" | "unknown-flags" | "no-plain-printing" | "cheapest";

export interface DefaultPrinting {
  printingId: string;
  /** Anything but "plain" is named to the user: the pick is not a verified basic printing. */
  outcome: DefaultPrintingOutcome;
}

const excludedSetTypes = new Set([
  "funny",
  "memorabilia",
  "box",
  "masterpiece",
  "promo",
  "token",
  "minigame",
  "treasure_chest",
  "vanguard",
]);
const secretLairSets = new Set(["sld", "slc"]);
// Scryfall tags every Universes Beyond printing with this promo type, including
// ordinary set types (#1124); its `security_stamp` is not ingested and newer UB sets use "oval".
const excludedPromoTypes = new Set(["sldbonus", "universesbeyond"]);
// Frame effects every ordinary printing of its kind carries (the legendary crown, double-faced frames, ...).
// Any other effect (showcase, extendedart, inverted, etched, shatteredglass, ...) is an alternate treatment.
// shortcut: an unknown future effect counts as alternate; extend this list if a plain frame is skipped.
const ordinaryFrameEffects = new Set([
  "legendary",
  "miracle",
  "nyxtouched",
  "devoid",
  "snow",
  "companion",
  "lesson",
  "tombstone",
  "colorshifted",
  "enchantment",
  "sunmoondfc",
  "compasslanddfc",
  "originpwdfc",
  "mooneldrazidfc",
  "waxingandwaningmoondfc",
  "convertdfc",
  "fandfc",
  "upsidedowndfc",
]);

function classify(c: PrintingCandidate): "plain" | "excluded" | "unknown" {
  if (
    c.promo === true ||
    c.fullArt === true ||
    (c.borderColor !== null && c.borderColor !== "black") ||
    c.frameEffects?.some((effect) => !ordinaryFrameEffects.has(effect)) ||
    (c.setType !== null && excludedSetTypes.has(c.setType)) ||
    secretLairSets.has(c.setCode) ||
    c.promoTypes?.some((type) => excludedPromoTypes.has(type))
  )
    return "excluded";
  return [c.promo, c.fullArt, c.borderColor, c.frameEffects, c.promoTypes, c.setType].includes(null)
    ? "unknown"
    : "plain";
}

function sharpThenNewest(a: PrintingCandidate, b: PrintingCandidate): number {
  if (a.sharp !== b.sharp) return a.sharp ? -1 : 1;
  if (a.releasedAt !== b.releasedAt)
    return a.releasedAt === null ? 1 : b.releasedAt === null ? -1 : a.releasedAt < b.releasedAt ? 1 : -1;
  return (
    a.setCode.localeCompare(b.setCode) ||
    a.collectorNumber.localeCompare(b.collectorNumber, "en", { numeric: true }) ||
    a.printingId.localeCompare(b.printingId)
  );
}

/** Newest plain printing; else the newest one with only unknown flags; else the newest paper printing; sharp pictures first in each. */
export function pickDefaultPrinting(candidates: readonly PrintingCandidate[]): DefaultPrinting | null {
  const sorted = [...candidates].sort(sharpThenNewest);
  const plain = sorted.find((c) => classify(c) === "plain");
  if (plain) return { printingId: plain.printingId, outcome: "plain" };
  const unknown = sorted.find((c) => classify(c) === "unknown");
  if (unknown) return { printingId: unknown.printingId, outcome: "unknown-flags" };
  const newest = sorted[0];
  return newest ? { printingId: newest.printingId, outcome: "no-plain-printing" } : null;
}

const preferredFinishOrder: Finish[] = ["nonfoil", "foil", "etched"];

/** Preferred supported finish per printing, matching the catalog search's default-finish order. */
function readPreferredFinishes(catalog: DatabaseConnection, printingIds: readonly string[]): Map<string, Finish> {
  const result = new Map<string, Finish>();
  if (printingIds.length === 0) return result;
  const rows = catalog.sqlite
    .prepare(
      `SELECT printing_id, finish FROM printing_finishes
       WHERE printing_id IN (${printingIds.map(() => "?").join(",")})
         AND finish IN ('nonfoil', 'foil', 'etched')`,
    )
    .all(...printingIds) as Array<{ printing_id: string; finish: Finish }>;
  for (const row of rows) {
    const current = result.get(row.printing_id);
    if (!current || preferredFinishOrder.indexOf(row.finish) < preferredFinishOrder.indexOf(current))
      result.set(row.printing_id, row.finish);
  }
  return result;
}

interface AddPrintingImage {
  faceIndex: number;
  imageSize: "small" | "normal";
  smallImage: boolean;
}

/** The first sourced face of each printing, matching the catalog search's preview pick. */
function readAddPrintingImages(
  catalog: DatabaseConnection,
  printingIds: readonly string[],
): Map<string, AddPrintingImage> {
  const result = new Map<string, AddPrintingImage>();
  if (printingIds.length === 0) return result;
  const rows = catalog.sqlite
    .prepare(
      `SELECT printing_id, face_index,
         CASE WHEN normal_uri_state = 'known' AND normal_uri IS NOT NULL THEN 'normal' ELSE 'small' END AS image_size,
         CASE WHEN small_uri_state = 'known' AND small_uri IS NOT NULL THEN 1 ELSE 0 END AS small_image
       FROM printing_images
       WHERE printing_id IN (${printingIds.map(() => "?").join(",")})
         AND ((normal_uri_state = 'known' AND normal_uri IS NOT NULL)
           OR (small_uri_state = 'known' AND small_uri IS NOT NULL))
       ORDER BY printing_id,
         CASE WHEN face_index = -1 THEN 0 ELSE face_index + 1 END,
         face_index`,
    )
    .all(...printingIds) as Array<{
    printing_id: string;
    face_index: number;
    image_size: "small" | "normal";
    small_image: number;
  }>;
  for (const row of rows)
    if (!result.has(row.printing_id))
      result.set(row.printing_id, {
        faceIndex: row.face_index,
        imageSize: row.image_size,
        smallImage: row.small_image === 1,
      });
  return result;
}

export interface AddPrinting {
  printingId: string;
  finish: Finish;
  faceIndex: number;
  imageSize: "small" | "normal";
  smallImage: boolean;
}

/**
 * Attach the printing an Add-card action takes by default. A failed or empty
 * lookup leaves the match without one, so the card is still added by Oracle
 * identity with the app's unlocked (default) printing.
 */
export function withAddPrinting<T extends { oracleId: string }>(
  catalog: DatabaseConnection,
  matches: readonly T[],
): Array<T & { addPrinting?: AddPrinting }> {
  const printings = new Map<string, DefaultPrinting>();
  const finishes = new Map<string, Finish>();
  const images = new Map<string, AddPrintingImage>();
  try {
    for (const [oracleId, picked] of readDefaultPrintings(
      catalog,
      matches.map((match) => match.oracleId),
    ))
      printings.set(oracleId, picked);
    const printingIds = [...printings.values()].map((picked) => picked.printingId);
    for (const [printingId, finish] of readPreferredFinishes(catalog, printingIds)) finishes.set(printingId, finish);
    for (const [printingId, image] of readAddPrintingImages(catalog, printingIds)) images.set(printingId, image);
  } catch {
    // A failed lookup must not hide the card; it adds with the app default printing.
  }
  return matches.map((match) => {
    const picked = printings.get(match.oracleId);
    const finish = picked ? finishes.get(picked.printingId) : undefined;
    const image = picked ? images.get(picked.printingId) : undefined;
    return {
      ...match,
      ...(picked && finish && image ? { addPrinting: { printingId: picked.printingId, finish, ...image } } : {}),
    };
  });
}

type CandidateRow = {
  oracle_id: string;
  printing_id: string;
  set_code: string;
  collector_number: string;
  released_at: string | null;
  promo: number | null;
  promo_types_json: string | null;
  full_art: number | null;
  border_color: string | null;
  frame_effects_json: string | null;
  set_type: string | null;
  soft: number;
};

function parseList(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
  } catch {
    return null;
  }
}

/** Default printing per Oracle id from the active catalog: English paper printings that have a sourced image. */
export function readDefaultPrintings(
  catalog: DatabaseConnection,
  oracleIds: readonly string[],
  cheapest = false,
): Map<string, DefaultPrinting> {
  const result = new Map<string, DefaultPrinting>();
  if (oracleIds.length === 0) return result;
  // A store whose catalog predates the printing flags (#1106) lacks the columns: read them as unknown (#1187).
  const hasFlags = Boolean(
    catalog.sqlite.prepare("SELECT 1 FROM pragma_table_info('printings') WHERE name = 'set_type'").get(),
  );
  const flags = hasFlags
    ? "p.promo, p.promo_types_json, p.full_art, p.border_color, p.frame_effects_json, p.set_type"
    : "NULL AS promo, NULL AS promo_types_json, NULL AS full_art, NULL AS border_color, NULL AS frame_effects_json, NULL AS set_type";
  const rows = catalog.sqlite
    .prepare(`
      SELECT p.oracle_id, p.printing_id, p.set_code, p.collector_number,
        CASE WHEN p.released_at_state = 'known' THEN p.released_at END AS released_at,
        ${flags}, ${sharpPictureFirst("p")} AS soft
      FROM printings p
      JOIN source_snapshots source ON source.id = p.source_snapshot_id AND source.status = 'active'
      WHERE p.oracle_id IN (SELECT value FROM json_each(?))
        AND p.language = 'en' AND instr(p.games_json, '"paper"') > 0
        AND lower(coalesce(p.set_name, '')) NOT LIKE '%front card%'
        AND EXISTS (
          SELECT 1 FROM printing_images image
          WHERE image.printing_id = p.printing_id
            AND ((image.small_uri_state = 'known' AND image.small_uri IS NOT NULL)
              OR (image.normal_uri_state = 'known' AND image.normal_uri IS NOT NULL))
        )
    `)
    .all(JSON.stringify([...new Set(oracleIds)])) as CandidateRow[];
  const byOracle = new Map<string, PrintingCandidate[]>();
  for (const row of rows) {
    const candidate: PrintingCandidate = {
      printingId: row.printing_id,
      setCode: row.set_code,
      collectorNumber: row.collector_number,
      releasedAt: row.released_at,
      promo: row.promo === null ? null : row.promo !== 0,
      promoTypes: parseList(row.promo_types_json),
      fullArt: row.full_art === null ? null : row.full_art !== 0,
      borderColor: row.border_color,
      frameEffects: parseList(row.frame_effects_json),
      setType: row.set_type,
      sharp: row.soft === 0,
    };
    byOracle.set(row.oracle_id, [...(byOracle.get(row.oracle_id) ?? []), candidate]);
  }
  const prices = new Map<string, string>();
  if (cheapest && rows.length > 0) {
    const candidates = [...byOracle].flatMap(([oracleId, list]) =>
      list.map((candidate) => ({ oracleId, printingId: candidate.printingId, finish: null })),
    );
    const amounts = getWantedPrices(catalog, candidates);
    candidates.forEach(({ printingId }, index) => {
      const amount = amounts[index];
      if (amount !== undefined) prices.set(printingId, amount);
    });
  }
  for (const [oracleId, candidates] of byOracle) {
    const picked = pickDefaultPrinting(candidates);
    if (!picked) continue;
    if (!cheapest) {
      result.set(oracleId, picked);
      continue;
    }
    let lowest: string | undefined;
    for (const candidate of candidates) {
      const price = prices.get(candidate.printingId);
      if (price !== undefined && (lowest === undefined || compareDecimalStrings(price, lowest) < 0)) lowest = price;
    }
    const pickedPrice = prices.get(picked.printingId);
    if (lowest === undefined || (pickedPrice !== undefined && compareDecimalStrings(pickedPrice, lowest) === 0)) {
      result.set(oracleId, picked);
      continue;
    }
    const cheapestPrice = lowest;
    const cheapestCandidates = candidates.filter((candidate) => {
      const price = prices.get(candidate.printingId);
      return price !== undefined && compareDecimalStrings(price, cheapestPrice) === 0;
    });
    const cheapestPick = pickDefaultPrinting(cheapestCandidates);
    result.set(oracleId, cheapestPick ? { printingId: cheapestPick.printingId, outcome: "cheapest" } : picked);
  }
  return result;
}
