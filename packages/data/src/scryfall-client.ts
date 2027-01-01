import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

export const SCRYFALL_BULK_ENDPOINT = "https://api.scryfall.com/bulk-data";
/** Scryfall asks for the app's real name and version; a test keeps it equal to package.json. */
export const SCRYFALL_USER_AGENT = "TheInfiniteArchive/0.5.4";
export const SCRYFALL_ACCEPT = "application/json";

export const scryfallBulkItemSchema = z
  .object({
    id: z.string().uuid(),
    type: z.string().trim().min(1),
    name: z.string().trim().min(1),
    updated_at: z.iso.datetime({ offset: true }),
    jsonl_download_uri: z.url().refine((value) => value.startsWith("https://"), {
      message: "Bulk downloads must use HTTPS",
    }),
    compressed_size: z.number().int().positive(),
  })
  .passthrough();

const bulkListSchema = z
  .object({
    data: z.array(scryfallBulkItemSchema).min(1),
  })
  .passthrough();

export type ScryfallBulkItem = z.infer<typeof scryfallBulkItemSchema>;
export type FetchImplementation = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ScryfallClientOptions {
  fetch?: FetchImplementation;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  minimumIntervalMs?: number;
  maximumAttempts?: number;
  maximumMetadataBytes?: number;
}

export class ScryfallHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ScryfallHttpError";
  }
}

export class ScryfallClient {
  private readonly fetchImplementation: FetchImplementation;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly minimumIntervalMs: number;
  private readonly maximumAttempts: number;
  private readonly maximumMetadataBytes: number;
  private nextRequestAt = 0;

  constructor(options: ScryfallClientOptions = {}) {
    this.fetchImplementation = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.now = options.now ?? Date.now;
    this.minimumIntervalMs = options.minimumIntervalMs ?? 200;
    this.maximumAttempts = options.maximumAttempts ?? 3;
    this.maximumMetadataBytes = options.maximumMetadataBytes ?? 2 * 1024 * 1024;
  }

  async get(url: string, signal?: AbortSignal): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maximumAttempts; attempt += 1) {
      signal?.throwIfAborted();
      await this.waitForRequestSlot(signal);
      try {
        const response = await this.fetchImplementation(url, {
          method: "GET",
          headers: {
            Accept: SCRYFALL_ACCEPT,
            "User-Agent": SCRYFALL_USER_AGENT,
          },
          signal,
        });
        if (response.ok) return response;

        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === this.maximumAttempts) {
          await response.body?.cancel();
          throw new ScryfallHttpError(`Scryfall request failed with HTTP ${response.status}.`, response.status);
        }

        const delay = retryDelayMilliseconds(response.headers.get("retry-after"), attempt, this.now());
        await response.body?.cancel();
        await this.sleepWithAbort(delay, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ScryfallHttpError) throw error;
        lastError = error;
        if (attempt === this.maximumAttempts) break;
        await this.sleepWithAbort(exponentialBackoff(attempt), signal);
      }
    }

    throw new Error(`Scryfall request failed after ${this.maximumAttempts} attempts.`, { cause: lastError });
  }

  async discoverAllCards(signal?: AbortSignal): Promise<ScryfallBulkItem> {
    return this.discoverBulkFeed("all_cards", signal);
  }

  async discoverOracleCards(signal?: AbortSignal): Promise<ScryfallBulkItem> {
    return this.discoverBulkFeed("oracle_cards", signal);
  }

  async discoverRulings(signal?: AbortSignal): Promise<ScryfallBulkItem> {
    return this.discoverBulkFeed("rulings", signal);
  }

  private async discoverBulkFeed(
    feed: "all_cards" | "oracle_cards" | "rulings",
    signal?: AbortSignal,
  ): Promise<ScryfallBulkItem> {
    const response = await this.get(SCRYFALL_BULK_ENDPOINT, signal);
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > this.maximumMetadataBytes) {
      await response.body?.cancel();
      throw new Error("Scryfall bulk metadata exceeds the configured size limit.");
    }

    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maximumMetadataBytes) {
      throw new Error("Scryfall bulk metadata exceeds the configured size limit.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error("Scryfall bulk metadata is not valid JSON.", { cause: error });
    }
    const list = bulkListSchema.parse(parsed);
    const matches = list.data.filter((item) => item.type === feed);
    if (matches.length !== 1) {
      throw new Error(`Expected one Scryfall ${feed} feed; found ${matches.length}.`);
    }
    return matches[0]!;
  }

  private async waitForRequestSlot(signal?: AbortSignal): Promise<void> {
    const delay = Math.max(0, this.nextRequestAt - this.now());
    if (delay > 0) await this.sleepWithAbort(delay, signal);
    this.nextRequestAt = this.now() + this.minimumIntervalMs;
  }

  private async sleepWithAbort(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (milliseconds <= 0) return;
    if (!signal) {
      await this.sleep(milliseconds);
      return;
    }
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        this.sleep(milliseconds),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal.reason ?? new Error("Scryfall request aborted."));
          signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
    signal.throwIfAborted();
  }
}

export interface DownloadBulkFileOptions {
  maximumBytes?: number;
  signal?: AbortSignal;
  /**
   * Receives measured compressed-byte progress. Publication is coalesced by
   * `progressByteInterval` so a large download cannot emit one report per chunk,
   * and the exact final byte count is always delivered.
   */
  onProgress?: (completedBytes: number, totalBytes: number) => void;
  /**
   * Minimum byte delta between progress publications. Injectable so tests can
   * assert coalescing deterministically without sleeping.
   */
  progressByteInterval?: number;
}

export interface DownloadedBulkFile {
  path: string;
  compressedBytes: number;
  sha256: string;
}

export async function downloadBulkFile(
  client: ScryfallClient,
  item: ScryfallBulkItem,
  destinationPath: string,
  options: DownloadBulkFileOptions = {},
): Promise<DownloadedBulkFile> {
  const maximumBytes = options.maximumBytes ?? 1024 * 1024 * 1024;
  if (item.compressed_size > maximumBytes) {
    throw new Error(`Scryfall bulk file declares ${item.compressed_size} bytes, above the ${maximumBytes}-byte limit.`);
  }
  await assertAbsent(destinationPath);
  await mkdir(dirname(destinationPath), { recursive: true });

  const temporaryPath = `${destinationPath}.partial-${randomUUID()}`;
  let linked = false;
  try {
    const response = await client.get(item.jsonl_download_uri, options.signal);
    if (!response.body) throw new Error("Scryfall bulk response has no body.");

    const hash = createHash("sha256");
    let compressedBytes = 0;
    const progressInterval = Math.max(1, options.progressByteInterval ?? 1024 * 1024);
    let reportedBytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        compressedBytes += chunk.length;
        if (compressedBytes > maximumBytes) {
          callback(new Error("Scryfall bulk download exceeded the configured size limit."));
          return;
        }
        hash.update(chunk);
        if (options.onProgress && compressedBytes - reportedBytes >= progressInterval) {
          reportedBytes = compressedBytes;
          options.onProgress(compressedBytes, item.compressed_size);
        }
        callback(null, chunk);
      },
    });

    await pipeline(Readable.fromWeb(response.body as never), meter, createWriteStream(temporaryPath, { flags: "wx" }), {
      signal: options.signal,
    });

    if (compressedBytes !== item.compressed_size) {
      throw new Error(
        `Scryfall bulk download size mismatch: expected ${item.compressed_size}, received ${compressedBytes}.`,
      );
    }
    // Always deliver the exact measured final value, even when the last
    // coalescing threshold was not crossed.
    if (options.onProgress && compressedBytes !== reportedBytes) {
      options.onProgress(compressedBytes, item.compressed_size);
    }
    await link(temporaryPath, destinationPath);
    linked = true;
    await rm(temporaryPath, { force: true });
    return {
      path: destinationPath,
      compressedBytes,
      sha256: hash.digest("hex"),
    };
  } catch (error) {
    await rm(temporaryPath, { force: true });
    if (linked) await rm(destinationPath, { force: true });
    throw error;
  }
}

async function assertAbsent(path: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Refusing to overwrite existing path: ${path}`);
}

function exponentialBackoff(attempt: number): number {
  return 500 * 2 ** (attempt - 1);
}

function retryDelayMilliseconds(retryAfter: string | null, attempt: number, now: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) return Math.max(0, timestamp - now);
  }
  return exponentialBackoff(attempt);
}
