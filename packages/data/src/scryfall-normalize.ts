import {
  type OracleCard,
  oracleCardSchema,
  type Printing,
  printingSchema,
  type SourceSnapshotRef,
} from "@mtg-tool/shared";
import { z } from "zod";

const colorSchema = z.enum(["W", "U", "B", "R", "G"]);
const raritySchema = z.enum(["common", "uncommon", "rare", "mythic", "special", "bonus"]);
const finishSchema = z.enum(["nonfoil", "foil", "etched"]);
const imageStatusSchema = z.enum(["missing", "placeholder", "lowres", "highres_scan"]);
const rawImageUrisSchema = z
  .object({
    small: z.url().optional(),
    normal: z.url().optional(),
  })
  .passthrough();
const extraLayouts = new Set(["token", "double_faced_token", "emblem", "art_series"]);

const rawFaceSchema = z
  .object({
    // Reversible cards carry the Oracle identity per face instead of at the root.
    oracle_id: z.string().uuid().nullish(),
    name: z.string().trim().min(1),
    flavor_name: z.string().trim().min(1).max(500).nullable().optional(),
    mana_cost: z.string().optional(),
    type_line: z.string().trim().min(1).optional(),
    oracle_text: z.string().optional(),
    printed_text: z.string().optional(),
    flavor_text: z.string().optional(),
    textless: z.boolean().optional(),
    colors: z.array(colorSchema).optional(),
    color_indicator: z.array(colorSchema).optional(),
    mana_value: z.number().finite().nonnegative().optional(),
    cmc: z.number().finite().nonnegative().optional(),
    power: z.string().nullable().optional(),
    toughness: z.string().nullable().optional(),
    loyalty: z.string().nullable().optional(),
    defense: z.string().nullable().optional(),
    image_uris: rawImageUrisSchema.nullable().optional(),
  })
  .passthrough();

const rawRelatedPartSchema = z
  .object({
    id: z.string().uuid(),
    component: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(500),
    type_line: z.string().max(500).nullable().optional(),
    uri: z.url().nullable().optional(),
  })
  .passthrough();

export const rawScryfallCardSchema = z
  .object({
    object: z.literal("card"),
    id: z.string().uuid(),
    oracle_id: z.string().uuid().nullish(),
    name: z.string().trim().min(1),
    printed_name: z.string().trim().min(1).max(500).nullable().optional(),
    flavor_name: z.string().trim().min(1).max(500).nullable().optional(),
    layout: z.string().trim().min(1),
    color_identity: z.array(colorSchema),
    mana_value: z.number().finite().nonnegative().optional(),
    cmc: z.number().finite().nonnegative().optional(),
    keywords: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    // Scryfall's current bulk feed contains the tap symbol (`T`) for a small
    // number of funny cards. Keep the source token here so the Commander
    // projection can preserve it as explicitly unsupported instead of
    // rejecting the whole catalog.
    produced_mana: z.array(z.string().trim().min(1).max(10)).max(6).optional(),
    color_indicator: z.array(colorSchema).optional(),
    image_status: imageStatusSchema.optional(),
    image_uris: rawImageUrisSchema.nullable().optional(),
    card_faces: z.array(rawFaceSchema).min(1).optional(),
    mana_cost: z.string().optional(),
    type_line: z.string().trim().min(1).optional(),
    oracle_text: z.string().optional(),
    printed_text: z.string().optional(),
    flavor_text: z.string().optional(),
    textless: z.boolean().optional(),
    colors: z.array(colorSchema).optional(),
    power: z.string().nullable().optional(),
    toughness: z.string().nullable().optional(),
    loyalty: z.string().nullable().optional(),
    defense: z.string().nullable().optional(),
    set: z.string().regex(/^[a-z0-9]{1,16}$/),
    set_name: z.string().trim().min(1).max(500),
    collector_number: z.string().min(1).max(100),
    lang: z.string().regex(/^[a-z]{2,3}$/),
    released_at: z.iso.date().nullable().optional(),
    rarity: raritySchema.optional(),
    promo: z.boolean().optional(),
    promo_types: z.array(z.string().trim().min(1).max(100)).max(50).nullable().optional(),
    full_art: z.boolean().optional(),
    border_color: z.string().trim().min(1).max(50).optional(),
    frame: z.string().trim().min(1).max(50).optional(),
    frame_effects: z.array(z.string().trim().min(1).max(100)).max(50).nullable().optional(),
    set_type: z.string().trim().min(1).max(100).optional(),
    variation: z.boolean().optional(),
    finishes: z.array(finishSchema).max(3),
    games: z.array(z.string().trim().min(1)).max(20),
    prices: z
      .object({
        usd: z.string().nullable().optional(),
        usd_foil: z.string().nullable().optional(),
        usd_etched: z.string().nullable().optional(),
        eur: z.string().nullable().optional(),
        eur_foil: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    all_parts: z.array(rawRelatedPartSchema).max(5_000).nullable().optional(),
  })
  .passthrough();

export interface NormalizedScryfallCard {
  oracleCard?: OracleCard;
  printing: Printing;
  printedName?: string;
  /** Name printed on this exact card when it renames the Oracle card. */
  flavorName?: string;
  /** Every distinct flavor name, including one per double-faced card face. */
  flavorAliases: Array<{ faceIndex: number; name: string }>;
  relatedParts: ScryfallRelatedPart[];
}

export interface ScryfallRelatedPart {
  relatedScryfallId: string;
  component: string;
  name: string;
  typeLine?: string;
  uri?: string;
}

export type RawScryfallCard = z.infer<typeof rawScryfallCardSchema>;
export type RawScryfallFace = z.infer<typeof rawFaceSchema>;

export function normalizeScryfallCard(input: unknown, source: SourceSnapshotRef): NormalizedScryfallCard {
  const raw = rawScryfallCardSchema.parse(input);
  const oracleId = isExtraLayout(raw.layout) ? undefined : resolveOracleIdentity(raw);
  const oracleCard = oracleId ? normalizeOracleCard(raw, oracleId, source) : undefined;
  const printing = printingSchema.parse({
    schemaVersion: 1,
    printingId: raw.id,
    oracleId: oracleId
      ? { state: "known", value: oracleId }
      : {
          state: "unknown",
          reason: raw.oracle_id ? "not-applicable" : "not-in-source",
          ...(raw.layout === "reversible_card" && !raw.oracle_id ? { detail: reversibleOracleDetail(raw) } : {}),
        },
    name: raw.name,
    setCode: raw.set,
    setName: raw.set_name,
    collectorNumber: raw.collector_number,
    language: raw.lang,
    releasedAt: raw.released_at
      ? { state: "known", value: raw.released_at }
      : { state: "unknown", reason: "not-in-source" },
    rarity: knowledge(raw.rarity),
    finishes: raw.finishes,
    games: raw.games,
    flags: {
      promo: knowledge(raw.promo),
      // Scryfall omits these two arrays when empty, so absence is "none" only
      // when the row proves it is a full card object (`promo` / `frame` present).
      promoTypes: knowledge(raw.promo_types ?? (raw.promo === undefined ? undefined : [])),
      fullArt: knowledge(raw.full_art),
      borderColor: knowledge(raw.border_color),
      frameEffects: knowledge(raw.frame_effects ?? (raw.frame === undefined ? undefined : [])),
      setType: knowledge(raw.set_type),
      variation: knowledge(raw.variation),
    },
    images: normalizeImages(raw),
    textFaces: normalizeTextFacts(raw),
    prices: normalizePrices(
      raw,
      source.providerUpdatedAt.state === "known" ? source.providerUpdatedAt.value : source.retrievedAt,
    ),
    source,
  });
  return {
    oracleCard,
    printing,
    printedName: raw.printed_name ?? undefined,
    ...normalizeFlavorNames(raw),
    relatedParts: (raw.all_parts ?? []).map((part) => ({
      relatedScryfallId: part.id,
      component: part.component,
      name: part.name,
      typeLine: part.type_line ?? undefined,
      uri: part.uri ?? undefined,
    })),
  };
}

function isExtraLayout(layout: string): boolean {
  return extraLayouts.has(layout);
}

// Secret Lair reversible cards omit the top-level Oracle identity and carry it
// per face instead. Both faces are one logical card only when every face that
// states an identity agrees; never guess which face wins.
export function resolveOracleIdentity(raw: RawScryfallCard): string | undefined {
  if (raw.oracle_id) return raw.oracle_id;
  if (raw.layout !== "reversible_card") return undefined;
  const faceIds = new Set((raw.card_faces ?? []).flatMap((face) => (face.oracle_id ? [face.oracle_id] : [])));
  return faceIds.size === 1 ? [...faceIds][0] : undefined;
}

function reversibleOracleDetail(raw: RawScryfallCard): string {
  const faceIds = (raw.card_faces ?? []).flatMap((face) => (face.oracle_id ? [face.oracle_id] : []));
  return faceIds.length === 0
    ? "Reversible card faces carry no Oracle identity."
    : "Reversible card faces disagree on the Oracle identity.";
}

function normalizeOracleCard(raw: RawScryfallCard, oracleId: string, source: SourceSnapshotRef): OracleCard {
  const rawFaces: RawScryfallFace[] = raw.card_faces ?? [
    {
      name: raw.name,
      mana_cost: raw.mana_cost,
      type_line: raw.type_line,
      oracle_text: raw.oracle_text,
      colors: raw.colors,
      power: raw.power,
      toughness: raw.toughness,
      loyalty: raw.loyalty,
      defense: raw.defense,
    },
  ];

  return oracleCardSchema.parse({
    schemaVersion: 1,
    oracleId,
    name: raw.name,
    layout: raw.layout,
    colorIdentity: raw.color_identity,
    manaValue: knowledge(raw.mana_value ?? raw.cmc),
    faces: rawFaces.map((face, faceIndex) => ({
      faceIndex,
      name: face.name,
      manaCost: knowledge(face.mana_cost),
      typeLine: knowledge(face.type_line),
      oracleText: knowledge(face.oracle_text),
      colors: knowledge(face.colors),
      power: knowledge(face.power),
      toughness: knowledge(face.toughness),
      loyalty: knowledge(face.loyalty),
      defense: knowledge(face.defense),
    })),
    source,
  });
}

function knowledge<T>(value: T | null | undefined) {
  return value === undefined || value === null
    ? ({ state: "unknown", reason: "not-in-source" } as const)
    : ({ state: "known", value } as const);
}

function normalizePrices(raw: RawScryfallCard, observedAt: string) {
  const values = raw.prices ?? {};
  const keys = [
    ["nonfoil", "USD", values.usd],
    ["foil", "USD", values.usd_foil],
    ["etched", "USD", values.usd_etched],
    ["nonfoil", "EUR", values.eur],
    ["foil", "EUR", values.eur_foil],
  ] as const;

  return (
    keys
      // A null Scryfall price carries no price, availability, provider-item, or
      // purchase-link fact. Preserve missingness at the read-model boundary
      // instead of growing one evidence-free observation per refresh.
      .filter(([finish, , amount]) => raw.finishes.includes(finish) && amount != null)
      .map(([finish, currency, amount]) => ({
        schemaVersion: 1 as const,
        printingId: raw.id,
        finish,
        currency,
        price: { state: "known", value: { amount: amount!, currency } } as const,
        provider: "scryfall",
        basis: "daily-estimate" as const,
        observedAt,
      }))
  );
}

function normalizeImages(raw: RawScryfallCard) {
  const status = raw.image_status ?? "missing";
  if (raw.image_uris) return [normalizedImage(-1, status, raw.image_uris)];
  if (raw.card_faces?.length) {
    return raw.card_faces.map((face, faceIndex) => normalizedImage(faceIndex, status, face.image_uris ?? undefined));
  }
  return [normalizedImage(-1, status, undefined)];
}

function normalizedImage(
  faceIndex: number,
  status: z.infer<typeof imageStatusSchema>,
  uris: z.infer<typeof rawImageUrisSchema> | undefined,
) {
  return {
    faceIndex,
    status,
    smallUri: knowledge(uris?.small),
    normalUri: knowledge(uris?.normal),
  };
}

// Logical text faces are independent of printing_images: a root single-faced
// card maps to logical face 0 (even though its root image uses face -1), and a
// card_faces array maps in source order to logical faces 0..n.
function normalizeTextFacts(raw: RawScryfallCard) {
  const faces: Array<{ printed_text?: string; flavor_text?: string; textless?: boolean }> = raw.card_faces ?? [
    { printed_text: raw.printed_text, flavor_text: raw.flavor_text },
  ];
  return faces.map((face, faceIndex) => ({
    faceIndex,
    // Print.CardSpecific fields are root-level for ordinary cards and
    // face-level for reversible cards. A face declaration takes precedence;
    // otherwise preserve the root declaration for ordinary multiface cards.
    printedText: normalizePrintedText(face.printed_text, face.textless ?? raw.textless, raw.lang),
    flavorText: normalizeFlavorText(face.flavor_text),
  }));
}

function normalizePrintedText(printedText: string | undefined, textless: boolean | undefined, language: string) {
  if (printedText !== undefined) return { state: "known" as const, value: printedText };
  if (textless) return { state: "known" as const, value: "" };
  if (language === "en") return { state: "unknown" as const, reason: "not-applicable" as const };
  return { state: "unknown" as const, reason: "not-in-source" as const };
}

function normalizeFlavorText(flavorText: string | undefined) {
  return flavorText !== undefined
    ? { state: "known" as const, value: flavorText }
    : { state: "known" as const, value: "" };
}

// Root flavor_name covers ordinary cards; reversible and double-faced cards
// carry it per face. Keep each distinct name as a searchable alias and one
// display name (the root value, or the face names joined like the Oracle name).
function normalizeFlavorNames(raw: RawScryfallCard): Pick<NormalizedScryfallCard, "flavorName" | "flavorAliases"> {
  const aliases: Array<{ faceIndex: number; name: string }> = [];
  const seen = new Set<string>();
  const add = (faceIndex: number, name: string | null | undefined) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    aliases.push({ faceIndex, name });
  };
  add(-1, raw.flavor_name);
  raw.card_faces?.forEach((face, faceIndex) => add(faceIndex, face.flavor_name));
  const faceNames = aliases.filter((alias) => alias.faceIndex >= 0).map((alias) => alias.name);
  const flavorName = raw.flavor_name ?? (faceNames.length > 0 ? faceNames.join(" // ") : undefined);
  return {
    ...(flavorName ? { flavorName } : {}),
    flavorAliases: aliases,
  };
}
