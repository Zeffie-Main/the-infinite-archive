import {
  type CommanderCatalogCharacteristic,
  type CommanderCatalogLegalityProjection,
  commanderCatalogLegalityProjectionSchema,
  type SourceSnapshotRef,
} from "@mtg-tool/shared";
import {
  type RawScryfallCard,
  type RawScryfallFace,
  rawScryfallCardSchema,
  resolveOracleIdentity,
} from "./scryfall-normalize.js";

type Fact<T> =
  | { state: "known"; value: T }
  | { state: "unknown"; reason: "not-in-source" | "not-applicable" | "unresolved"; detail?: string }
  | {
      state: "unsupported";
      reason: "incomplete-characteristics" | "unmodeled-rule" | "unsupported-card-type";
      detail?: string;
    };

const unknown = (detail?: string): Fact<never> => ({
  state: "unknown",
  reason: "not-in-source",
  ...(detail ? { detail } : {}),
});

type ProducedMana = "W" | "U" | "B" | "R" | "G" | "C";
const supportedProducedMana = new Set<ProducedMana>(["W", "U", "B", "R", "G", "C"]);

function normalizeProducedMana(values: string[] | undefined): Fact<ProducedMana[]> {
  if (values === undefined) return unknown();
  const unsupported = [...new Set(values.filter((value) => !supportedProducedMana.has(value as ProducedMana)))];
  if (unsupported.length > 0) {
    return {
      state: "unsupported",
      reason: "unmodeled-rule",
      detail: `Scryfall produced_mana contains unmodeled value(s): ${unsupported.join(", ")}.`,
    };
  }
  return known(values as ProducedMana[]);
}

const known = <T>(value: T): Fact<T> => ({ state: "known", value });

const characteristic = (value: string | null | undefined): Fact<string> => {
  if (value === null) return { state: "unknown", reason: "not-applicable" };
  return value === undefined ? unknown() : known(value);
};

function rawFaces(raw: RawScryfallCard): RawScryfallFace[] {
  return (
    raw.card_faces ?? [
      {
        name: raw.name,
        mana_cost: raw.mana_cost,
        type_line: raw.type_line,
        oracle_text: raw.oracle_text,
        colors: raw.colors,
        color_indicator: raw.color_indicator,
        mana_value: raw.mana_value,
        cmc: raw.cmc,
        power: raw.power,
        toughness: raw.toughness,
      },
    ]
  );
}

function faceRole(raw: RawScryfallCard, faceIndex: number): CommanderCatalogCharacteristic["role"] {
  if (raw.layout === "split") return "split-part";
  if (raw.layout === "adventure") return faceIndex === 0 ? "single" : "adventure";
  if (["transform", "modal_dfc", "reversible_card", "double_faced_token"].includes(raw.layout)) {
    return faceIndex === 0 ? "front" : "back";
  }
  if (raw.layout === "meld") {
    const self = raw.all_parts?.find((part) => part.id === raw.id);
    return self?.component === "meld_result" ? "meld-result" : "meld-part";
  }
  if (faceIndex > 0) return "alternative";
  return "single";
}

function normalizeCharacteristics(raw: RawScryfallCard): CommanderCatalogCharacteristic[] {
  const rootManaValue = raw.mana_value ?? raw.cmc;
  return rawFaces(raw).map((face, faceIndex) => {
    const manaValue = face.mana_value ?? face.cmc ?? (raw.card_faces ? undefined : rootManaValue);
    return {
      faceIndex,
      role: faceRole(raw, faceIndex),
      englishName: face.name,
      manaCost: face.mana_cost === undefined ? unknown() : known(face.mana_cost),
      manaValue: manaValue === undefined ? unknown() : known(manaValue),
      typeLine: face.type_line === undefined ? unknown() : known(face.type_line),
      oracleText: face.oracle_text === undefined ? unknown() : known(face.oracle_text),
      colors: face.colors === undefined ? unknown() : known(face.colors),
      colorIndicator: known(face.color_indicator ?? []),
      power: characteristic(face.power),
      toughness: characteristic(face.toughness),
    };
  });
}

function completeCharacteristics(raw: RawScryfallCard, faces: CommanderCatalogCharacteristic[]): Fact<boolean> {
  const supportedLayouts = new Set([
    "normal",
    "split",
    "flip",
    "transform",
    "modal_dfc",
    "meld",
    "leveler",
    "class",
    "saga",
    "adventure",
    "prepare",
    "mutate",
    "prototype",
    "case",
    "reversible_card",
  ]);
  if (!supportedLayouts.has(raw.layout)) {
    return {
      state: "unsupported",
      reason: "unsupported-card-type",
      detail: `Catalog layout ${raw.layout} is outside the Commander projection contract.`,
    };
  }
  // Scryfall puts an adventure's, split's, flip's or prepare's colors on the card.
  const cardColorsKnown = raw.colors !== undefined && raw.colors !== null;
  const complete = faces.every(
    (face) =>
      face.typeLine.state === "known" &&
      face.oracleText.state === "known" &&
      (face.colors.state === "known" || cardColorsKnown),
  );
  return known(complete);
}

function alternativeLinks(raw: RawScryfallCard) {
  if (raw.all_parts === undefined || raw.all_parts === null) {
    return raw.layout === "meld" ? unknown("Meld characteristics require exact related-part metadata.") : known([]);
  }
  const links = raw.all_parts
    .filter((part) => ["meld_part", "meld_result", "combo_piece"].includes(part.component))
    .map((part) => ({
      kind:
        part.component === "meld_part" || part.component === "meld_result" || part.component === "combo_piece"
          ? (part.component.replace("_", "-") as "meld-part" | "meld-result" | "combo-piece")
          : ("other" as const),
      sourcePrintingId: part.id,
      englishName: part.name,
      typeLine: part.type_line == null ? unknown() : known(part.type_line),
    }));
  if (links.length > 100) {
    return {
      state: "unsupported" as const,
      reason: "unmodeled-rule" as const,
      detail: `Scryfall all_parts contains ${links.length} modeled alternative links; the Commander projection caps this fact at 100.`,
    };
  }
  return known(links);
}

function knownTexts(faces: CommanderCatalogCharacteristic[]): string[] | undefined {
  const values: string[] = [];
  for (const face of faces) {
    if (face.oracleText.state !== "known") return undefined;
    values.push(face.oracleText.value);
  }
  return values;
}

function commanderPermissions(texts: string[] | undefined) {
  if (!texts) return unknown("Commander permission requires complete Oracle text.");
  const permissions = new Set<"can-be-commander" | "can-be-one-of-commanders">();
  for (const text of texts) {
    if (/can be your commander\.?/i.test(text)) permissions.add("can-be-commander");
    if (/can be one of your commanders\.?/i.test(text)) permissions.add("can-be-one-of-commanders");
  }
  return known([...permissions]);
}

function pairingInputs(faces: CommanderCatalogCharacteristic[], texts: string[] | undefined) {
  if (!texts || faces.some((face) => face.typeLine.state !== "known")) {
    return unknown("Pairing markers require complete type lines and Oracle text.");
  }
  const markers: Array<
    | { kind: "partner" }
    | { kind: "partner-keyed"; key: string; label: string }
    | { kind: "friends-forever" }
    | { kind: "partner-with"; targetEnglishName: string }
    | { kind: "choose-a-background" }
    | { kind: "background" }
    | { kind: "doctors-companion" }
  > = [];
  if (
    faces.some((face) => face.typeLine.state === "known" && /(?:^|\s|—)Background(?:\s|$)/i.test(face.typeLine.value))
  ) {
    markers.push({ kind: "background" });
  }
  let unmodeledPartner: string | undefined;
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      const keyed = /^Partner\s*[—–-]\s*([^(]+?)(?:\s*\(|$)/i.exec(line.trim());
      if (keyed?.[1]) {
        const label = keyed[1].trim();
        markers.push({ kind: "partner-keyed", key: label.toLowerCase(), label });
        continue;
      }
      if (/^Friends forever(?:\s*\(|$)/i.test(line.trim())) {
        markers.push({ kind: "friends-forever" });
        continue;
      }
      const partnerWith = /^Partner with ([^(]+?)(?:\s*\(|$)/i.exec(line.trim());
      if (partnerWith?.[1]) markers.push({ kind: "partner-with", targetEnglishName: partnerWith[1].trim() });
      else if (/^Partner(?:\s*\(|$)/i.test(line.trim())) markers.push({ kind: "partner" });
      else if (/^Partner\b/i.test(line.trim())) unmodeledPartner = line.trim();
      if (/^Choose a Background(?:\s*\(|$)/i.test(line.trim())) markers.push({ kind: "choose-a-background" });
      if (/^Doctor's companion(?:\s*\(|$)/i.test(line.trim())) markers.push({ kind: "doctors-companion" });
    }
  }
  if (unmodeledPartner) {
    return {
      state: "unsupported" as const,
      reason: "unmodeled-rule" as const,
      detail: `The catalog contains a Partner-style ability outside the modeled variants: ${unmodeledPartner.slice(0, 120)}`,
    };
  }
  return known(markers);
}

function preGameChoice(texts: string[] | undefined) {
  if (!texts) return unknown("Pre-game choices require complete Oracle text.");
  const relevant = texts.filter((text) => /before the game begins/i.test(text));
  if (relevant.length === 0) return known({ kind: "none" as const });
  if (relevant.every((text) => /before the game begins[^.]*choose (?:a|one) color/i.test(text))) {
    return known({ kind: "choose-color" as const, minimum: 1, maximum: 1 });
  }
  return {
    state: "unsupported" as const,
    reason: "unmodeled-rule" as const,
    detail: "The catalog contains a pre-game choice outside the modeled color-choice input.",
  };
}

function copyPermission(texts: string[] | undefined) {
  if (!texts) return unknown("Copy permission requires complete Oracle text.");
  const text = texts.join("\n");
  const anyNumber = /A deck can have any number of cards named ([^.]+)\./i.exec(text);
  if (anyNumber?.[1]) return known({ kind: "any-number" as const, targetEnglishName: anyNumber[1].trim() });
  const upTo =
    /A deck can have up to (\d+|one|two|three|four|five|six|seven|eight|nine|ten) cards named ([^.]+)\./i.exec(text);
  if (upTo?.[1] && upTo[2]) {
    const wordCounts: Record<string, number> = {
      one: 1,
      two: 2,
      three: 3,
      four: 4,
      five: 5,
      six: 6,
      seven: 7,
      eight: 8,
      nine: 9,
      ten: 10,
    };
    const maximum = /^\d+$/.test(upTo[1]) ? Number(upTo[1]) : wordCounts[upTo[1].toLowerCase()];
    if (maximum !== undefined) {
      return known({ kind: "up-to" as const, maximum, targetEnglishName: upTo[2].trim() });
    }
  }
  return known({ kind: "default-single" as const });
}

function basicLandTypes(faces: CommanderCatalogCharacteristic[]) {
  if (faces.some((face) => face.typeLine.state !== "known"))
    return unknown("Basic land types require complete type lines.");
  const values = ["Plains", "Island", "Swamp", "Mountain", "Forest", "Wastes"] as const;
  return known(
    values.filter((value) =>
      faces.some(
        (face) =>
          face.typeLine.state === "known" && new RegExp(`(?:^|[\\s—])${value}(?:$|\\s)`).test(face.typeLine.value),
      ),
    ),
  );
}

function startingDeckCharacteristics(faces: CommanderCatalogCharacteristic[]): CommanderCatalogCharacteristic[] {
  return faces.filter((face) => ["single", "front", "split-part", "meld-part", "meld-result"].includes(face.role));
}

function companionPredicateInputs(
  raw: RawScryfallCard,
  faces: CommanderCatalogCharacteristic[],
  texts: string[] | undefined,
) {
  const values = <T>(items: Fact<T>[]): Fact<T[]> =>
    items.every((item) => item.state === "known")
      ? known(items.map((item) => (item as { state: "known"; value: T }).value))
      : unknown();
  const startingCharacteristics = startingDeckCharacteristics(faces);
  const companionCondition =
    texts === undefined
      ? unknown("Companion condition requires complete Oracle text.")
      : known(
          texts
            .map((text) =>
              /^Companion\s+[—-]\s+(.+?)(?:\s+\(If this card is your chosen companion\b.*)?$/im.exec(text)?.[1]?.trim(),
            )
            .find(Boolean) ?? null,
        );
  const manaValue = raw.mana_value ?? raw.cmc;
  return {
    manaValue: manaValue === undefined ? unknown() : known(manaValue),
    manaCosts: values(startingCharacteristics.map((face) => face.manaCost)),
    typeLines: values(startingCharacteristics.map((face) => face.typeLine)),
    oracleTexts: values(startingCharacteristics.map((face) => face.oracleText)),
    companionCondition,
  };
}

/** Normalize one permitted Scryfall card object into provider-neutral P2-02 inputs. */
export function normalizeScryfallCommanderCatalogFacts(
  input: unknown,
  source: SourceSnapshotRef,
): CommanderCatalogLegalityProjection | undefined {
  const raw = rawScryfallCardSchema.parse(input);
  const oracleId = resolveOracleIdentity(raw);
  if (!oracleId || ["token", "double_faced_token", "emblem", "art_series"].includes(raw.layout)) return undefined;

  const faces = normalizeCharacteristics(raw);
  const texts = knownTexts(faces);
  return commanderCatalogLegalityProjectionSchema.parse({
    schemaVersion: 1,
    oracleId,
    sourceSnapshotId: source.snapshotId,
    englishName: raw.name,
    layout: known(raw.layout),
    characteristics: faces,
    characteristicsComplete: completeCharacteristics(raw, faces),
    alternativeLinks: alternativeLinks(raw),
    colorIdentity: known(raw.color_identity),
    producedMana: normalizeProducedMana(raw.produced_mana),
    preGameChoice: preGameChoice(texts),
    // Scryfall exposes the canonical English Oracle name but no complete,
    // official interchangeable-name equivalence set. Do not infer one from
    // localized names, printed names, aliases, punctuation, or fuzzy matching.
    interchangeableNames: unknown("Official interchangeable-name metadata is not present in the catalog source."),
    commanderPermissions: commanderPermissions(texts),
    basicLandTypes: basicLandTypes(faces),
    pairing: pairingInputs(faces, texts),
    copyPermission: copyPermission(texts),
    companionPredicateInputs: companionPredicateInputs(raw, faces, texts),
  });
}
