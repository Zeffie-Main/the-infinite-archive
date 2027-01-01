import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import { replaceFile } from "./atomic-file.js";
import { type BoosterContentsLookup, type BoosterKind, setBoosterContents } from "./booster-kind.js";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import type { DatabaseConnection } from "./database.js";

const MTGJSON_BASE = "https://mtgjson.com/api/v5/";
const META_URL = `${MTGJSON_BASE}Meta.json`;
const SHEET_CARDS_URL = `${MTGJSON_BASE}csv/setBoosterSheetCards.csv.gz`;
const CARD_IDENTIFIERS_URL = `${MTGJSON_BASE}csv/cardIdentifiers.csv.gz`;
const SHEET_CARDS_HEADER = ["setCode", "boosterName", "sheetName", "cardUuid", "cardWeight"];
const CARD_IDENTIFIERS_HEADER = ["uuid", "scryfallId"];
const DEFAULT_MINIMUM_RESOLVED_PRINTINGS = 50_000;
const MAX_UNRESOLVED_RATIO = 0.1;
const RESOLUTION_BATCH_SIZE = 500;

const regularBoosterNames = new Set([
  "play",
  "draft",
  "set",
  "set-jp",
  "jp",
  "default",
  "jumpstart",
  "jumpstart-v2",
  "six",
  "tournament",
  "starter",
  "value",
  "preview",
  "mirran",
  "phyrexian",
  "compleat",
  "fate",
  "convention",
  "convention-2021",
  "beginner",
]);

type BoosterGroup = "regular" | "collector" | "other" | "digital";
type StoredBoosterKind = "r" | "c" | "o";

export interface BoosterContentsReport {
  path: string;
  bytes: number;
  mtgjsonDate: string;
  mtgjsonVersion: string;
  setsWithBoosters: number;
  printings: number;
  resolvedIds: number;
  unresolvedIds: number;
}

export interface FetchBoosterContentsOptions {
  connection: DatabaseConnection;
  path: string;
  signal?: AbortSignal;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** The 50,000 default refuses a mostly unresolved or empty download. */
  minimumResolvedPrintings?: number;
}

interface StoredBoosterContents {
  format: 1;
  mtgjsonDate: string;
  mtgjsonVersion: string;
  savedAt: string;
  setsWithBoosters: string[];
  printings: Record<string, Record<string, StoredBoosterKind>>;
}

function boosterGroup(name: string): BoosterGroup {
  if (
    name === "arena" ||
    name.startsWith("arena-") ||
    name === "play-arena" ||
    name === "mtgo" ||
    name === "duelspromo" ||
    name === "treasure-chest"
  )
    return "digital";
  if (regularBoosterNames.has(name) || name.startsWith("theme-")) return "regular";
  if (name.startsWith("collector")) return "collector";
  return "other";
}

function kindRank(kind: StoredBoosterKind): number {
  return kind === "r" ? 3 : kind === "c" ? 2 : 1;
}

function* csvRows(text: string, label: string): Generator<{ fields: string[]; line: number }> {
  let lineNumber = 0;
  for (const rawLine of text.split("\n")) {
    lineNumber += 1;
    let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (lineNumber === 1 && line.startsWith("\uFEFF")) line = line.slice(1);
    if (!line.trim()) continue;
    if (line.includes('"')) throw new Error(`${label} contains an unexpected quoted field on line ${lineNumber}`);
    yield { fields: line.split(","), line: lineNumber };
  }
}

function nextRow(rows: Generator<{ fields: string[]; line: number }>, label: string) {
  const first = rows.next();
  if (first.done) throw new Error(`${label} is empty`);
  return first.value;
}

function parseSheetCards(text: string): {
  sheetKinds: Map<string, StoredBoosterKind>;
  setsWithBoosters: Set<string>;
} {
  const label = "setBoosterSheetCards.csv.gz";
  const rows = csvRows(text, label);
  const header = nextRow(rows, label);
  if (
    header.fields.length !== SHEET_CARDS_HEADER.length ||
    header.fields.some((field, index) => field !== SHEET_CARDS_HEADER[index])
  )
    throw new Error(`${label} has an unexpected header`);
  const sheetKinds = new Map<string, StoredBoosterKind>();
  const setsWithBoosters = new Set<string>();
  for (const { fields, line } of rows) {
    if (fields.length !== SHEET_CARDS_HEADER.length)
      throw new Error(`${label} row ${line} has ${fields.length} columns instead of 5`);
    const [setCode, boosterName, , cardUuid] = fields;
    if (!setCode || !boosterName || !cardUuid) throw new Error(`${label} row ${line} is incomplete`);
    const group = boosterGroup(boosterName);
    if (group === "digital") continue;
    if (group === "regular") setsWithBoosters.add(setCode.toLowerCase());
    const kind: StoredBoosterKind = group === "regular" ? "r" : group === "collector" ? "c" : "o";
    const existing = sheetKinds.get(cardUuid);
    if (!existing || kindRank(kind) > kindRank(existing)) sheetKinds.set(cardUuid, kind);
  }
  return { sheetKinds, setsWithBoosters };
}

function parseCardIdentifiers(text: string, neededUuids: ReadonlySet<string>): Map<string, string> {
  const label = "cardIdentifiers.csv.gz";
  const rows = csvRows(text, label);
  const header = nextRow(rows, label);
  if (
    header.fields.length < CARD_IDENTIFIERS_HEADER.length ||
    header.fields[0] !== CARD_IDENTIFIERS_HEADER[0] ||
    header.fields[1] !== CARD_IDENTIFIERS_HEADER[1]
  )
    throw new Error(`${label} has an unexpected header`);
  const width = header.fields.length;
  const scryfallByUuid = new Map<string, string>();
  for (const { fields, line } of rows) {
    if (fields.length !== width)
      throw new Error(`${label} row ${line} has ${fields.length} columns instead of ${width}`);
    const uuid = fields[0];
    if (!uuid || !neededUuids.has(uuid)) continue;
    scryfallByUuid.set(uuid, fields[1] ?? "");
  }
  return scryfallByUuid;
}

function resolvePrintingKeys(
  connection: DatabaseConnection,
  ids: readonly string[],
): Map<string, { setCode: string; collectorNumber: string }> {
  const result = new Map<string, { setCode: string; collectorNumber: string }>();
  if (!ids.length) return result;
  const table = catalogLookupTables(connection, "printings")[0];
  if (!table) throw new Error("Catalog printings lookup is unavailable");
  for (let index = 0; index < ids.length; index += RESOLUTION_BATCH_SIZE) {
    const batch = ids.slice(index, index + RESOLUTION_BATCH_SIZE);
    const rows = connection.sqlite
      .prepare(
        `SELECT printing_id, set_code, collector_number FROM ${table} WHERE printing_id IN (${batch.map(() => "?").join(",")})`,
      )
      .all(...batch) as Array<{ printing_id: string; set_code: string; collector_number: string }>;
    for (const row of rows) {
      result.set(row.printing_id, {
        setCode: row.set_code.toLowerCase(),
        collectorNumber: row.collector_number,
      });
    }
  }
  return result;
}

async function fetchVerifiedGzip(
  url: string,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const response = await fetchImpl(url, { signal });
  if (!response.ok) throw new Error(`MTGJSON download failed (HTTP ${response.status}) for ${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const hashResponse = await fetchImpl(`${url}.sha256`, { signal });
  if (!hashResponse.ok) throw new Error(`MTGJSON hash download failed (HTTP ${hashResponse.status}) for ${url}`);
  const expected = /[a-fA-F0-9]{64}/.exec(await hashResponse.text())?.[0]?.toLowerCase();
  if (!expected) throw new Error(`MTGJSON hash file is invalid for ${url}`);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`MTGJSON hash mismatch for ${url}`);
  signal?.throwIfAborted();
  return bytes;
}

async function fetchMeta(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<{ date: string; version: string }> {
  signal?.throwIfAborted();
  const response = await fetchImpl(META_URL, { signal });
  if (!response.ok) throw new Error(`MTGJSON Meta.json download failed (HTTP ${response.status})`);
  const parsed: unknown = await response.json();
  const meta =
    parsed && typeof parsed === "object" && "meta" in parsed && parsed.meta && typeof parsed.meta === "object"
      ? (parsed.meta as Record<string, unknown>)
      : undefined;
  if (!meta || typeof meta.date !== "string" || typeof meta.version !== "string")
    throw new Error("MTGJSON Meta.json is missing meta.date or meta.version");
  return { date: meta.date, version: meta.version };
}

function isValidStoredFile(value: unknown): value is StoredBoosterContents {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.format !== 1) return false;
  if (
    typeof record.mtgjsonDate !== "string" ||
    typeof record.mtgjsonVersion !== "string" ||
    typeof record.savedAt !== "string"
  )
    return false;
  if (
    !Array.isArray(record.setsWithBoosters) ||
    !record.setsWithBoosters.every((setCode) => typeof setCode === "string")
  )
    return false;
  if (!record.printings || typeof record.printings !== "object" || Array.isArray(record.printings)) return false;
  for (const entries of Object.values(record.printings as Record<string, unknown>)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return false;
    for (const kind of Object.values(entries as Record<string, unknown>)) {
      if (kind !== "r" && kind !== "c" && kind !== "o") return false;
    }
  }
  return true;
}

export async function readBoosterContents(path: string): Promise<BoosterContentsLookup> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isValidStoredFile(parsed)) throw new Error("Unsupported booster contents format");
    const printings = parsed.printings;
    const setsWithBoosters = new Set(parsed.setsWithBoosters);
    return {
      format: 1,
      kindOf(setCode: string, collectorNumber: string): BoosterKind {
        if (typeof setCode !== "string" || typeof collectorNumber !== "string") return "unknown";
        const set = setCode.toLowerCase();
        const stored = printings[set]?.[collectorNumber];
        if (stored === "r") return "regular";
        if (stored === "c") return "collector";
        if (stored === "o") return "other";
        return setsWithBoosters.has(set) ? "none" : "unknown";
      },
    };
  } catch {
    return {
      format: null,
      kindOf: () => "unknown",
    };
  }
}

/** Loads the booster contents the filter SQL reads, or clears them when no file is available. */
export async function useBoosterContents(path: string | null): Promise<void> {
  setBoosterContents(path === null ? null : await readBoosterContents(path));
}

export async function fetchBoosterContents(options: FetchBoosterContentsOptions): Promise<BoosterContentsReport> {
  const { connection, path, signal, fetch: injectedFetch } = options;
  const minimumResolvedPrintings = options.minimumResolvedPrintings ?? DEFAULT_MINIMUM_RESOLVED_PRINTINGS;
  const fetchImpl = injectedFetch ?? fetch;
  signal?.throwIfAborted();
  const meta = await fetchMeta(fetchImpl, signal);
  const [sheetBytes, identifierBytes] = await Promise.all([
    fetchVerifiedGzip(SHEET_CARDS_URL, fetchImpl, signal),
    fetchVerifiedGzip(CARD_IDENTIFIERS_URL, fetchImpl, signal),
  ]);
  signal?.throwIfAborted();
  const sheetText = gunzipSync(sheetBytes).toString("utf8");
  const identifierText = gunzipSync(identifierBytes).toString("utf8");
  const { sheetKinds, setsWithBoosters } = parseSheetCards(sheetText);
  const scryfallByUuid = parseCardIdentifiers(identifierText, new Set(sheetKinds.keys()));

  const uuidsById = new Map<string, string[]>();
  for (const uuid of sheetKinds.keys()) {
    const scryfallId = scryfallByUuid.get(uuid);
    if (!scryfallId) continue;
    const existing = uuidsById.get(scryfallId);
    if (existing) existing.push(uuid);
    else uuidsById.set(scryfallId, [uuid]);
  }
  const resolvedById = resolvePrintingKeys(connection, [...uuidsById.keys()]);
  const printingsBySet = new Map<string, Record<string, StoredBoosterKind>>();
  let resolvedIds = 0;
  for (const [scryfallId, uuids] of uuidsById) {
    const target = resolvedById.get(scryfallId);
    if (!target) continue;
    resolvedIds += uuids.length;
    for (const uuid of uuids) {
      const kind = sheetKinds.get(uuid)!;
      const entries = printingsBySet.get(target.setCode) ?? {};
      const existing = entries[target.collectorNumber];
      if (!existing || kindRank(kind) > kindRank(existing)) entries[target.collectorNumber] = kind;
      printingsBySet.set(target.setCode, entries);
    }
  }
  const totalIds = sheetKinds.size;
  const unresolvedIds = totalIds - resolvedIds;
  if (resolvedIds < minimumResolvedPrintings)
    throw new Error(
      `Booster contents resolved ${resolvedIds} printings, fewer than the required ${minimumResolvedPrintings}`,
    );
  if (totalIds > 0 && unresolvedIds / totalIds > MAX_UNRESOLVED_RATIO)
    throw new Error(`Booster contents left ${unresolvedIds} of ${totalIds} printings unresolved, more than 10%`);

  const sortedSets = [...setsWithBoosters].sort();
  const printings: Record<string, Record<string, StoredBoosterKind>> = {};
  for (const setCode of [...printingsBySet.keys()].sort()) {
    const entries = printingsBySet.get(setCode)!;
    const sortedEntries: Record<string, StoredBoosterKind> = {};
    for (const collectorNumber of Object.keys(entries).sort()) {
      sortedEntries[collectorNumber] = entries[collectorNumber]!;
    }
    printings[setCode] = sortedEntries;
  }
  const data: StoredBoosterContents = {
    format: 1,
    mtgjsonDate: meta.date,
    mtgjsonVersion: meta.version,
    savedAt: new Date().toISOString(),
    setsWithBoosters: sortedSets,
    printings,
  };
  const serialized = JSON.stringify(data);
  signal?.throwIfAborted();
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, "utf8");
    signal?.throwIfAborted();
    await replaceFile(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  const written = Buffer.byteLength(serialized, "utf8");
  return {
    path,
    bytes: written,
    mtgjsonDate: meta.date,
    mtgjsonVersion: meta.version,
    setsWithBoosters: sortedSets.length,
    printings: [...printingsBySet.values()].reduce((total, entries) => total + Object.keys(entries).length, 0),
    resolvedIds,
    unresolvedIds,
  };
}
