import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SYMBOLOGY_URL = "https://api.scryfall.com/symbology";
export const SYMBOL_USER_AGENT = "TheInfiniteArchive/0.5.4";
export const ASSET_DIRECTORY = "apps/web/public/assets/mana/symbols";
export const MANIFEST_FILE = "manifest.json";
export const GENERATED_MODULE = "apps/web/src/mana-symbol-bundle.ts";
export const MAX_SYMBOL_BYTES = 64 * 1024;
export const MAX_BUNDLE_BYTES = 512 * 1024;
const MINIMUM_INTERVAL_MS = 200;
const MAXIMUM_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 60_000;

const SvgHost = "svgs.scryfall.io";
const SvgPath = "/card-symbols/";
const SvgElements = new Set(["svg", "g", "circle", "path"]);
const SvgAttributes = new Set([
  "xmlns",
  "viewBox",
  "fill",
  "fill-rule",
  "stroke",
  "transform",
  "cx",
  "cy",
  "r",
  "d",
  "id",
  "opacity",
]);

class StopRetryError extends Error {}

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sleep(milliseconds) {
  return new Promise((done) => setTimeout(done, milliseconds));
}

// Scryfall requests one accurate client name; the source register caps us at
// five request starts per second and serializes every call.
let nextRequestAt = 0;

async function request(url, accept) {
  let lastError;
  for (let attempt = 1; attempt <= MAXIMUM_ATTEMPTS; attempt += 1) {
    const wait = Math.max(0, nextRequestAt - Date.now());
    if (wait) await sleep(wait);
    nextRequestAt = Date.now() + MINIMUM_INTERVAL_MS;
    try {
      const response = await fetch(url, {
        headers: { Accept: accept, "User-Agent": SYMBOL_USER_AGENT },
        redirect: "error",
      });
      if (response.ok) return response;
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === MAXIMUM_ATTEMPTS) {
        await response.body?.cancel();
        throw new StopRetryError(`${url} failed with HTTP ${response.status}.`);
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter > MAX_RETRY_AFTER_MS / 1000) {
        await response.body?.cancel();
        throw new StopRetryError(
          `${url} asked to retry after ${retryAfter}s, over the ${MAX_RETRY_AFTER_MS / 1000}s bound; not retrying.`,
        );
      }
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** (attempt - 1);
      await response.body?.cancel();
      await sleep(Math.min(delay, MAX_RETRY_AFTER_MS));
    } catch (error) {
      lastError = error;
      if (error instanceof StopRetryError) throw error;
      if (attempt === MAXIMUM_ATTEMPTS) break;
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
  throw new Error(`Could not fetch ${url}.`, { cause: lastError });
}

function requireString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string.`);
  return value.trim();
}

function symbolFileName(svgUri) {
  let url;
  try {
    url = new URL(svgUri);
  } catch {
    throw new Error(`Mana symbol URI is invalid: ${svgUri}`);
  }
  if (url.protocol !== "https:" || url.hostname !== SvgHost || url.username || url.password || url.search) {
    throw new Error(`Mana symbol URI must use the approved ${SvgHost} host over HTTPS: ${svgUri}`);
  }
  if (!url.pathname.startsWith(SvgPath)) throw new Error(`Mana symbol URI has an unexpected path: ${svgUri}`);
  const file = decodeURIComponent(url.pathname.slice(SvgPath.length));
  if (!/^[A-Za-z0-9_.-]+\.svg$/.test(file) || file.includes("..")) {
    throw new Error(`Mana symbol file name is unsafe: ${file}`);
  }
  return file;
}

// Bundled: every symbol the provider marks as representing mana, plus tap, untap,
// energy, ticket and other rules-text symbols. The rest stay raw text.
const RULES_TEXT_SYMBOLS = new Set(["{T}", "{Q}", "{E}", "{TK}", "{P}", "{CHAOS}", "{PW}", "{A}", "{D}"]);
export function selectSymbols(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.data)) {
    throw new Error("Scryfall symbology response must contain a data array.");
  }
  const selected = payload.data
    .filter((item) => item && (item.represents_mana === true || RULES_TEXT_SYMBOLS.has(item.symbol)))
    .map((item) => {
      const symbol = requireString(item.symbol, "Mana symbol");
      if (!/^\{.+\}$/.test(symbol)) throw new Error(`Mana symbol is not brace-delimited: ${symbol}`);
      const svgUri = requireString(item.svg_uri, `${symbol} SVG URI`);
      return {
        symbol,
        svgUri,
        file: symbolFileName(svgUri),
        english: requireString(item.english, `${symbol} English name`),
      };
    });
  if (selected.length < 60) throw new Error(`Scryfall returned only ${selected.length} mana symbols.`);
  const symbols = new Set();
  const files = new Set();
  for (const item of selected) {
    if (symbols.has(item.symbol)) throw new Error(`Duplicate mana symbol: ${item.symbol}`);
    if (files.has(item.file)) throw new Error(`Two mana symbols share ${item.file}.`);
    symbols.add(item.symbol);
    files.add(item.file);
  }
  return selected.sort((left, right) => (left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0));
}

export function validateSvg(bytes) {
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_SYMBOL_BYTES) {
    throw new Error(`Mana symbol SVG must be 1-${MAX_SYMBOL_BYTES} bytes, got ${bytes.byteLength}.`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!/^\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg[\s>]/i.test(text)) throw new Error("Mana symbol asset is not an SVG.");
  const body = text.replace(/^\s*<\?xml[\s\S]*?\?>\s*/, "");
  if (/<[!?]/.test(body)) throw new Error("Mana symbol SVG contains a declaration, doctype or processing instruction.");
  if (/<\s*(?:script|foreignObject|style|image|use)\b/i.test(body)) {
    throw new Error("Mana symbol SVG contains a disallowed element.");
  }
  if (/\son[a-z]+\s*=/i.test(body)) throw new Error("Mana symbol SVG contains an event-handler attribute.");
  if (/\s(?:xlink:)?href\s*=/i.test(body)) throw new Error("Mana symbol SVG contains an external reference attribute.");
  if (/@import|url\(|javascript:|data:/i.test(body)) {
    throw new Error("Mana symbol SVG contains an external or active value.");
  }
  let parsedTags = 0;
  for (const match of body.matchAll(/<(\/?)([A-Za-z][\w:-]*)([^>]*)>/g)) {
    parsedTags += 1;
    if (!SvgElements.has(match[2])) throw new Error(`Mana symbol SVG contains a disallowed element: ${match[2]}.`);
    for (const attribute of match[3].matchAll(/([A-Za-z_:][\w:.-]*)\s*=/g)) {
      if (!SvgAttributes.has(attribute[1])) {
        throw new Error(`Mana symbol SVG contains a disallowed attribute: ${attribute[1]}.`);
      }
    }
  }
  if (parsedTags !== (body.match(/</g) ?? []).length) throw new Error("Mana symbol SVG contains malformed markup.");
}

export function buildManifest(entries, fetchedAt) {
  const symbols = {};
  let totalBytes = 0;
  for (const entry of entries) {
    symbols[entry.symbol] = {
      file: entry.file,
      english: entry.english,
      svgUri: entry.svgUri,
      sha256: entry.sha256,
      byteLength: entry.byteLength,
    };
    totalBytes += entry.byteLength;
  }
  if (totalBytes > MAX_BUNDLE_BYTES) {
    throw new Error(`Mana symbol bundle is ${totalBytes} bytes, over the ${MAX_BUNDLE_BYTES}-byte budget.`);
  }
  return {
    source: SYMBOLOGY_URL,
    fetchedAt,
    symbolCount: entries.length,
    totalBytes,
    symbols,
  };
}

export function renderModule(manifest) {
  const lines = Object.entries(manifest.symbols).map(
    ([symbol, entry]) =>
      `  ${JSON.stringify(symbol)}: { file: ${JSON.stringify(entry.file)}, english: ${JSON.stringify(entry.english)} },`,
  );
  return [
    "// Generated by scripts/fetch-mana-symbols.mjs; do not edit by hand.",
    `// Source: ${manifest.source} (fetched ${manifest.fetchedAt}).`,
    "// Provenance and per-file hashes: apps/web/public/assets/mana/symbols/manifest.json.",
    "export interface ManaSymbolAsset {",
    "  file: string;",
    "  english: string;",
    "}",
    "",
    "export const MANA_SYMBOL_BUNDLE: Record<string, ManaSymbolAsset> = {",
    ...lines,
    "};",
    "",
  ].join("\n");
}

function sameSymbols(left, right) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => {
    const a = left[key];
    const b = right[key];
    return (
      b &&
      a.file === b.file &&
      a.english === b.english &&
      a.svgUri === b.svgUri &&
      a.sha256 === b.sha256 &&
      a.byteLength === b.byteLength
    );
  });
}

async function writeAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.part`;
  await writeFile(temporary, content, { flag: "wx" });
  await rename(temporary, path);
}

export async function fetchBundle(root = projectRoot) {
  const response = await request(SYMBOLOGY_URL, "application/json");
  const payload = await response.json();
  const selected = selectSymbols(payload);
  const assetDirectory = join(root, ASSET_DIRECTORY);
  const fetchedAt = new Date().toISOString();
  const entries = [];
  let totalBytes = 0;
  for (const item of selected) {
    const svgResponse = await request(item.svgUri, "image/svg+xml");
    const bytes = new Uint8Array(await svgResponse.arrayBuffer());
    validateSvg(bytes);
    totalBytes += bytes.byteLength;
    entries.push({ ...item, bytes });
  }
  if (totalBytes > MAX_BUNDLE_BYTES) {
    throw new Error(`Mana symbol bundle is ${totalBytes} bytes, over the ${MAX_BUNDLE_BYTES}-byte budget.`);
  }

  const previous = await readManifest(join(assetDirectory, MANIFEST_FILE)).catch(() => undefined);
  const unchanged =
    previous &&
    previous.source === SYMBOLOGY_URL &&
    previous.symbolCount === entries.length &&
    sameSymbols(
      previous.symbols,
      Object.fromEntries(
        entries.map((entry) => [
          entry.symbol,
          {
            file: entry.file,
            english: entry.english,
            svgUri: entry.svgUri,
            sha256: digest(entry.bytes),
            byteLength: entry.bytes.byteLength,
          },
        ]),
      ),
    );
  const manifestTime = unchanged ? previous.fetchedAt : fetchedAt;
  const manifest = buildManifest(
    entries.map((entry) => ({ ...entry, sha256: digest(entry.bytes), byteLength: entry.bytes.byteLength })),
    manifestTime,
  );
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  await mkdir(assetDirectory, { recursive: true });
  for (const entry of entries) {
    const path = join(assetDirectory, entry.file);
    const existing = await readFile(path).catch(() => undefined);
    if (existing && digest(existing) === digest(entry.bytes)) continue;
    await writeAtomic(path, entry.bytes);
  }
  const keep = new Set(entries.map((entry) => entry.file));
  for (const name of await readdir(assetDirectory)) {
    if (name.endsWith(".svg") && !keep.has(name)) await rm(join(assetDirectory, name), { force: true });
  }
  const previousManifest = await readFile(join(assetDirectory, MANIFEST_FILE), "utf8").catch(() => undefined);
  if (previousManifest !== manifestText) await writeAtomic(join(assetDirectory, MANIFEST_FILE), manifestText);
  const generatedPath = join(root, GENERATED_MODULE);
  const generated = renderModule(manifest);
  const previousGenerated = await readFile(generatedPath, "utf8").catch(() => undefined);
  if (previousGenerated !== generated) await writeAtomic(generatedPath, generated);
  return {
    symbolCount: entries.length,
    totalBytes: manifest.totalBytes,
    fetchedAt: manifest.fetchedAt,
    changed: !unchanged,
  };
}

async function readManifest(path) {
  const value = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Mana-symbol manifest is invalid.");
  if (value.source !== SYMBOLOGY_URL) throw new Error("Mana-symbol manifest has an unexpected source.");
  if (typeof value.fetchedAt !== "string" || Number.isNaN(Date.parse(value.fetchedAt))) {
    throw new Error("Mana-symbol manifest has an invalid fetch date.");
  }
  if (!Number.isSafeInteger(value.symbolCount) || value.symbolCount < 60) {
    throw new Error("Mana-symbol manifest has too few symbols.");
  }
  if (!value.symbols || typeof value.symbols !== "object" || Array.isArray(value.symbols)) {
    throw new Error("Mana-symbol manifest has no symbol table.");
  }
  return value;
}

function generatedSymbols(text) {
  const found = new Map();
  const pattern = /^ {2}("(?:\\.|[^"\\])+"): \{ file: ("(?:\\.|[^"\\])+"), english: ("(?:\\.|[^"\\])+") \},$/gm;
  for (const match of text.matchAll(pattern)) {
    found.set(JSON.parse(match[1]), { file: JSON.parse(match[2]), english: JSON.parse(match[3]) });
  }
  return found;
}

export async function checkBundle(root = projectRoot) {
  const assetDirectory = join(root, ASSET_DIRECTORY);
  const manifest = await readManifest(join(assetDirectory, MANIFEST_FILE));
  const names = await readdir(assetDirectory);
  const tracked = new Map();
  let totalBytes = 0;
  for (const [symbol, entry] of Object.entries(manifest.symbols)) {
    if (!entry || typeof entry !== "object") throw new Error(`Manifest entry ${symbol} is invalid.`);
    if (!/^[A-Za-z0-9_.-]+\.svg$/.test(entry.file) || entry.file.includes("..")) {
      throw new Error(`Manifest entry ${symbol} has an unsafe file name.`);
    }
    if (tracked.has(entry.file)) throw new Error(`Two manifest entries share ${entry.file}.`);
    tracked.set(entry.file, symbol);
    const bytes = new Uint8Array(await readFile(join(assetDirectory, entry.file)));
    validateSvg(bytes);
    if (bytes.byteLength !== entry.byteLength || digest(bytes) !== entry.sha256) {
      throw new Error(`Manifest hash or byte length does not match ${entry.file}.`);
    }
    totalBytes += bytes.byteLength;
  }
  for (const name of names) {
    if (name.endsWith(".svg") && !tracked.has(name)) throw new Error(`Untracked mana-symbol asset: ${name}`);
  }
  if (tracked.size !== manifest.symbolCount) throw new Error("Manifest symbol count does not match its table.");
  if (totalBytes !== manifest.totalBytes) throw new Error("Manifest total bytes do not match its files.");
  if (totalBytes > MAX_BUNDLE_BYTES) throw new Error("Mana-symbol bundle exceeds its byte budget.");

  const generated = generatedSymbols(await readFile(join(root, GENERATED_MODULE), "utf8"));
  for (const [symbol, entry] of Object.entries(manifest.symbols)) {
    const generatedEntry = generated.get(symbol);
    if (!generatedEntry || generatedEntry.file !== entry.file || generatedEntry.english !== entry.english) {
      throw new Error(`Generated module is stale for ${symbol}; rerun scripts/fetch-mana-symbols.mjs.`);
    }
  }
  if (generated.size !== manifest.symbolCount) throw new Error("Generated module has untracked symbols.");
  return { symbolCount: manifest.symbolCount, totalBytes, fetchedAt: manifest.fetchedAt };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).includes("--check")) {
    const result = await checkBundle();
    console.log(
      `Mana symbols OK: ${result.symbolCount} files, ${result.totalBytes} bytes, fetched ${result.fetchedAt}.`,
    );
  } else {
    const result = await fetchBundle();
    console.log(
      `Mana symbols ${result.changed ? "updated" : "unchanged"}: ${result.symbolCount} files, ${result.totalBytes} bytes, fetched ${result.fetchedAt}.`,
    );
  }
}
