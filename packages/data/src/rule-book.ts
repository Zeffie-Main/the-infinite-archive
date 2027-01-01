import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseRuleBook, type RuleBook } from "@mtg-tool/shared";
import { replaceFile } from "./atomic-file.js";
import { type FetchImplementation, ScryfallClient } from "./scryfall-client.js";

export const RULE_BOOK_FILENAME = "rule-book.txt";
export const RULES_PAGE_URL = "https://magic.wizards.com/en/rules";
const RULE_BOOK_LINK_HOST = "media.wizards.com";
const RULE_BOOK_LINK_MARKER = "MagicCompRules";
const MAXIMUM_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAXIMUM_REDIRECTS = 5;

export type RuleBookReadResult =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ready"; downloadedAt: string; book: RuleBook };

export interface RuleBookDownloadOptions {
  dataRoot: string;
  fetch?: FetchImplementation;
  signal?: AbortSignal;
}

export interface RuleBookDownloadResult {
  state: "ready";
  downloadedAt: string;
  book: RuleBook;
  changed: boolean;
}

interface RuleBookCacheEntry {
  size: number;
  mtimeMs: number;
  result: RuleBookReadResult;
}

const cache = new Map<string, RuleBookCacheEntry>();

function ruleBookPath(dataRoot: string): string {
  return resolve(join(dataRoot, RULE_BOOK_FILENAME));
}

function isWizardsHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "wizards.com" || host.endsWith(".wizards.com");
}

function guardedFetch(fetchImpl: FetchImplementation, input: string | URL, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? undefined;
  const follow = async (): Promise<Response> => {
    let current = new URL(String(input));
    if (current.protocol !== "https:") throw new Error("The rules download must use HTTPS.");
    for (let redirects = 0; ; redirects += 1) {
      signal?.throwIfAborted();
      const response = await fetchImpl(current.href, { ...init, redirect: "manual" });
      if (response.status < 300 || response.status >= 400) return response;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new Error("The rules page redirected without a destination.");
      if (redirects >= MAXIMUM_REDIRECTS) throw new Error("Too many redirects while downloading the rules.");
      const next = new URL(location, current);
      if (next.protocol !== "https:" || !isWizardsHost(next.hostname))
        throw new Error("The rules download redirected outside Wizards of the Coast.");
      current = next;
    }
  };
  return follow();
}

async function readBoundedBody(response: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array> {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`The rules download exceeds ${limit} bytes.`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new Error(`The rules download exceeds ${limit} bytes.`);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelOnAbort = () => {
    reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancelOnAbort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error(`The rules download exceeds ${limit} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancelOnAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function findRuleBookUrl(html: string): string {
  const matches = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw) continue;
    let url: URL;
    try {
      url = new URL(raw.replaceAll(" ", "%20"), RULES_PAGE_URL);
    } catch {
      continue;
    }
    if (
      url.protocol !== "https:" ||
      url.host !== RULE_BOOK_LINK_HOST ||
      !url.pathname.startsWith("/") ||
      !url.pathname.includes(RULE_BOOK_LINK_MARKER) ||
      !url.pathname.toLowerCase().endsWith(".txt")
    )
      continue;
    matches.add(url.href);
  }
  if (matches.size === 0) throw new Error("The rules page has no Comprehensive Rules text link.");
  if (matches.size > 1) throw new Error("The rules page has more than one Comprehensive Rules text link.");
  return [...matches][0]!;
}

function strictUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Removes the cache entry for one data root before reading a freshly written file. */
function invalidate(dataRoot: string): void {
  cache.delete(ruleBookPath(dataRoot));
}

export async function readRuleBook(dataRoot: string): Promise<RuleBookReadResult> {
  const path = ruleBookPath(dataRoot);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      cache.delete(path);
      return { state: "missing" };
    }
    return { state: "unreadable" };
  }
  const cached = cache.get(path);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.result;
  let result: RuleBookReadResult;
  try {
    if (!info.isFile()) throw new Error("The saved rules are not a file.");
    const book = parseRuleBook(strictUtf8(await readFile(path)));
    result = book ? { state: "ready", downloadedAt: info.mtime.toISOString(), book } : { state: "unreadable" };
  } catch {
    result = { state: "unreadable" };
  }
  cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, result });
  return result;
}

/**
 * Downloads Wizards' Comprehensive Rules on request, validates them, and only
 * then replaces the saved copy. A failed download keeps the previous file.
 */
export async function downloadRuleBook(options: RuleBookDownloadOptions): Promise<RuleBookDownloadResult> {
  const { dataRoot, signal } = options;
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const client = new ScryfallClient({
    fetch: (input, init) => guardedFetch(fetchImpl, input, init),
    minimumIntervalMs: 0,
    maximumAttempts: 1,
  });

  const pageBytes = await readBoundedBody(
    await client.get(RULES_PAGE_URL, requestSignal),
    MAXIMUM_DOWNLOAD_BYTES,
    requestSignal,
  );
  const rulesUrl = findRuleBookUrl(new TextDecoder("utf-8").decode(pageBytes));
  const rulesBytes = await readBoundedBody(
    await client.get(rulesUrl, requestSignal),
    MAXIMUM_DOWNLOAD_BYTES,
    requestSignal,
  );
  const book = parseRuleBook(strictUtf8(rulesBytes));
  if (!book) throw new Error("The downloaded rules could not be read.");

  const path = ruleBookPath(dataRoot);
  const existing = await readFile(path).catch(() => undefined);
  if (existing && existing.byteLength === rulesBytes.byteLength && Buffer.compare(existing, rulesBytes) === 0) {
    const current = await readRuleBook(dataRoot);
    if (current.state === "ready") return { ...current, changed: false };
  }

  await mkdir(resolve(dataRoot), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, rulesBytes, { flag: "wx" });
    requestSignal.throwIfAborted();
    await replaceFile(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  invalidate(dataRoot);
  const current = await readRuleBook(dataRoot);
  if (current.state !== "ready") throw new Error("The saved rules could not be read after download.");
  return { ...current, changed: true };
}
