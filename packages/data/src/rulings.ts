import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { replaceFile } from "./atomic-file.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { type FetchImplementation, ScryfallClient } from "./scryfall-client.js";

export const RULINGS_FILENAME = "rulings.sqlite";
const SCHEMA_VERSION = 1;
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const DEFAULT_MINIMUM_RULINGS = 40_000;

const rulingLineSchema = z.strictObject({
  object: z.literal("ruling"),
  oracle_id: z.string().uuid(),
  source: z.enum(["wotc", "scryfall"]),
  published_at: z.iso.date(),
  comment: z.string().min(1),
});

export type RulingSource = "wotc" | "scryfall";

export interface Ruling {
  publishedAt: string;
  source: RulingSource;
  comment: string;
}

export type RulingsAnswer = { state: "ready"; updatedAt: string; rulings: Ruling[] } | { state: "not-downloaded" };

export interface FetchRulingsOptions {
  path: string;
  signal?: AbortSignal;
  client?: ScryfallClient;
  fetch?: FetchImplementation;
  minimumRulings?: number;
}

export interface RulingsReport {
  path: string;
  bytes: number;
  updatedAt: string;
  savedAt: string;
  count: number;
  cards: number;
}

export function readRulings(path: string, oracleId: string): RulingsAnswer {
  let connection: DatabaseConnection | undefined;
  try {
    connection = openDatabase(path, { readonly: true, fileMustExist: true });
    if (connection.sqlite.pragma("user_version", { simple: true }) !== SCHEMA_VERSION) {
      return { state: "not-downloaded" };
    }
    const meta = connection.sqlite.prepare("SELECT updated_at FROM meta").get() as { updated_at?: unknown } | undefined;
    if (!meta || typeof meta.updated_at !== "string") return { state: "not-downloaded" };
    const rows = connection.sqlite
      .prepare("SELECT published_at, source, comment FROM rulings WHERE oracle_id = ? ORDER BY position")
      .all(oracleId) as Array<{ published_at: unknown; source: unknown; comment: unknown }>;
    const rulings: Ruling[] = rows.map((row) => {
      if (
        typeof row.published_at !== "string" ||
        (row.source !== "wotc" && row.source !== "scryfall") ||
        typeof row.comment !== "string"
      ) {
        throw new Error("Card rulings are damaged.");
      }
      return { publishedAt: row.published_at, source: row.source, comment: row.comment };
    });
    return { state: "ready", updatedAt: meta.updated_at, rulings };
  } catch {
    return { state: "not-downloaded" };
  } finally {
    try {
      connection?.close();
    } catch {
      // Closing a damaged reader must not hide the not-downloaded answer.
    }
  }
}

export async function fetchRulings(options: FetchRulingsOptions): Promise<RulingsReport> {
  const { path, signal } = options;
  const minimumRulings = options.minimumRulings ?? DEFAULT_MINIMUM_RULINGS;
  const client = options.client ?? new ScryfallClient(options.fetch ? { fetch: options.fetch } : {});
  signal?.throwIfAborted();
  const item = await client.discoverRulings(signal);
  if (item.compressed_size > MAX_UNPACKED_BYTES) {
    throw new Error(`Scryfall rulings bulk file is larger than the ${MAX_UNPACKED_BYTES}-byte limit.`);
  }
  const response = await client.get(item.jsonl_download_uri, signal);
  const compressed = new Uint8Array(await response.arrayBuffer());
  if (compressed.byteLength > MAX_UNPACKED_BYTES) {
    throw new Error(`Scryfall rulings bulk download is larger than the ${MAX_UNPACKED_BYTES}-byte limit.`);
  }
  signal?.throwIfAborted();
  const unpacked = gunzipSync(compressed, { maxOutputLength: MAX_UNPACKED_BYTES });
  const text = unpacked.toString("utf8");

  const byCard = new Map<string, Ruling[]>();
  const seen = new Set<string>();
  let count = 0;
  let lineNumber = 0;
  for (const rawLine of text.split("\n")) {
    lineNumber += 1;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    signal?.throwIfAborted();
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`Rulings line ${lineNumber} is not valid JSON.`, { cause: error });
    }
    const result = rulingLineSchema.safeParse(parsed);
    if (!result.success) throw new Error(`Rulings line ${lineNumber} is invalid.`);
    const ruling = result.data;
    const key = `${ruling.oracle_id}\u0000${ruling.published_at}\u0000${ruling.source}\u0000${ruling.comment}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let rulings = byCard.get(ruling.oracle_id);
    if (!rulings) {
      rulings = [];
      byCard.set(ruling.oracle_id, rulings);
    }
    rulings.push({ publishedAt: ruling.published_at, source: ruling.source, comment: ruling.comment });
    count += 1;
  }
  if (count < minimumRulings) {
    throw new Error(`Rulings file has ${count} rulings, fewer than the required ${minimumRulings}.`);
  }

  const savedAt = new Date().toISOString();
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let connection: DatabaseConnection | undefined;
  try {
    const db = openDatabase(temporary);
    connection = db;
    db.sqlite.pragma("journal_mode = DELETE");
    db.sqlite.exec(`
      CREATE TABLE rulings(
        oracle_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        published_at TEXT NOT NULL,
        source TEXT NOT NULL,
        comment TEXT NOT NULL,
        PRIMARY KEY(oracle_id, position)
      ) WITHOUT ROWID;
      CREATE TABLE meta(
        updated_at TEXT NOT NULL,
        saved_at TEXT NOT NULL,
        count INTEGER NOT NULL
      );
    `);
    const insertRuling = db.sqlite.prepare(
      "INSERT INTO rulings(oracle_id, position, published_at, source, comment) VALUES (?, ?, ?, ?, ?)",
    );
    const insertMeta = db.sqlite.prepare("INSERT INTO meta(updated_at, saved_at, count) VALUES (?, ?, ?)");
    db.sqlite.transaction(() => {
      for (const [oracleId, rulings] of byCard) {
        rulings.sort((left, right) => right.publishedAt.localeCompare(left.publishedAt));
        rulings.forEach((ruling, position) => {
          insertRuling.run(oracleId, position, ruling.publishedAt, ruling.source, ruling.comment);
        });
      }
      insertMeta.run(item.updated_at, savedAt, count);
    })();
    db.sqlite.pragma(`user_version = ${SCHEMA_VERSION}`);
    db.close();
    connection = undefined;
    signal?.throwIfAborted();
    const bytes = (await stat(temporary)).size;
    await replaceFile(temporary, path);
    return {
      path,
      bytes,
      updatedAt: item.updated_at,
      savedAt,
      count,
      cards: byCard.size,
    };
  } finally {
    try {
      connection?.close();
    } catch {
      // A failed build is already handled by the caller.
    }
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      await rm(`${temporary}${suffix}`, { force: true }).catch(() => {});
    }
  }
}
