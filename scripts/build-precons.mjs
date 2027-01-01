import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const outputDir = new URL("../data/precons/", import.meta.url);
const type = "Commander Deck";
const collectorEdition = /\s+Collector['’]s Edition(?=\s*\(|$)/i;
const anthologyCodes = new Set(["CMA", "CM2"]);
const dedupeRule =
  "Keep the standard release over a Collector's Edition with the same base name, set and date, and the original over a later Commander Anthology (CMA/CM2) release of the same name. Compare names case-insensitively and keep variants without a counterpart.";

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const codePattern = /^[A-Za-z0-9]+$/;
const isText = (value) => typeof value === "string" && value.trim().length > 0;

function cardEntry(card, filename) {
  const { name, setCode, number, count } = card;
  const scryfallId = card.identifiers?.scryfallId ?? null;
  if (
    !isText(name) ||
    !isText(setCode) ||
    !codePattern.test(setCode) ||
    !isText(number) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    (scryfallId !== null && (!isText(scryfallId) || !uuidPattern.test(scryfallId)))
  ) {
    throw new Error(`Invalid card entry in ${filename}`);
  }
  return {
    name,
    setCode,
    number,
    count,
    scryfallId: scryfallId?.toLowerCase() ?? null,
    ...(card.isFoil === true || card.isEtched === true ? { foil: true } : {}),
  };
}

function tokenPrintings(tokens, filename) {
  const byPrinting = new Map();
  for (const token of tokens) {
    const { name, scryfallId } = cardEntry(token, filename);
    if (!scryfallId || !isText(token.type)) throw new Error(`Invalid token entry in ${filename}`);
    if (!byPrinting.has(scryfallId)) byPrinting.set(scryfallId, { name, scryfallId, typeLine: token.type });
  }
  return [...byPrinting.values()];
}

export async function buildPrecons(inputDir, targetDir = outputDir) {
  const indexBytes = await readFile(join(inputDir, "DeckList.json"));
  const { meta, data } = JSON.parse(indexBytes);
  if (!isText(meta?.version) || !isText(meta?.date) || !datePattern.test(meta.date) || !Array.isArray(data)) {
    throw new Error("Invalid MTGJSON DeckList.json metadata or index");
  }
  const commanderIndex = data.filter((entry) => entry.type === type);
  const byFilename = new Map();
  for (const entry of commanderIndex) {
    if (!isText(entry.fileName) || !/^[A-Za-z0-9_-]+$/.test(entry.fileName)) {
      throw new Error("Invalid MTGJSON Commander filename");
    }
    const filename = `${entry.fileName}.json`;
    if (byFilename.has(filename)) throw new Error(`Duplicate Commander filename ${filename}`);
    byFilename.set(filename, entry);
  }
  const filenames = [...byFilename.keys()].sort(compare);
  const available = new Set(
    (await readdir(inputDir, { withFileTypes: true })).filter((file) => file.isFile()).map((file) => file.name),
  );
  const missing = filenames.filter((filename) => !available.has(filename));
  if (missing.length)
    throw new Error(`Missing ${missing.length} MTGJSON Commander files in ${inputDir}: ${missing.join(", ")}`);

  const hash = createHash("sha256");
  const addHash = (filename, bytes) =>
    hash.update(`${filename}\t${createHash("sha256").update(bytes).digest("hex")}\n`);
  addHash("DeckList.json", indexBytes);
  const decks = [];
  for (const filename of filenames) {
    const reference = byFilename.get(filename);
    const bytes = await readFile(join(inputDir, filename));
    addHash(filename, bytes);
    const { meta: deckMeta, data: deck } = JSON.parse(bytes);
    if (
      deckMeta?.version !== meta.version ||
      deckMeta?.date !== meta.date ||
      deck?.type !== type ||
      !isText(deck.name) ||
      deck.name !== reference.name ||
      !isText(deck.code) ||
      !codePattern.test(deck.code) ||
      deck.code !== reference.code ||
      !isText(deck.releaseDate) ||
      !datePattern.test(deck.releaseDate) ||
      deck.releaseDate !== reference.releaseDate ||
      !Array.isArray(deck.commander) ||
      !Array.isArray(deck.mainBoard) ||
      !deck.mainBoard.length ||
      (deck.tokens !== undefined && !Array.isArray(deck.tokens))
    ) {
      throw new Error(`Invalid or mismatched pinned MTGJSON deck ${filename}`);
    }
    decks.push({
      id: reference.fileName,
      name: deck.name,
      setCode: deck.code,
      releaseDate: deck.releaseDate,
      type,
      commanders: deck.commander.map((card) => cardEntry(card, filename)),
      mainBoard: deck.mainBoard.map((card) => cardEntry(card, filename)),
      ...(deck.tokens?.length ? { tokens: tokenPrintings(deck.tokens, filename) } : {}),
    });
  }

  // Keep standard Collector's Edition counterparts and original releases of Commander Anthology reprints.
  const standard = decks.filter((deck) => !collectorEdition.test(deck.name));
  const precons = decks.filter((deck) => {
    if (collectorEdition.test(deck.name)) {
      const baseName = deck.name.replace(collectorEdition, "").toLowerCase();
      return !standard.some(
        (other) =>
          other.name.toLowerCase() === baseName &&
          other.setCode === deck.setCode &&
          other.releaseDate === deck.releaseDate,
      );
    }
    return (
      !anthologyCodes.has(deck.setCode) ||
      !standard.some(
        (other) =>
          !anthologyCodes.has(other.setCode) &&
          other.name.toLowerCase() === deck.name.toLowerCase() &&
          other.releaseDate < deck.releaseDate,
      )
    );
  });
  precons.sort(
    (left, right) =>
      compare(right.releaseDate, left.releaseDate) || compare(left.name, right.name) || compare(left.id, right.id),
  );
  const source = {
    name: "MTGJSON",
    url: "https://mtgjson.com/api/v5/DeckList.json",
    version: meta.version,
    date: meta.date,
    licence: "MIT",
    attribution: "Precon decklists from MTGJSON (mtgjson.com), MIT",
    sha256: hash.digest("hex"),
    dedupeRule,
  };
  await mkdir(targetDir, { recursive: true });
  // One card per line keeps the committed file small and its diffs readable.
  const text = JSON.stringify({ source, precons }, null, 2).replace(
    /\{\n\s+("name"[^{}[\]]*?)\n\s+\}/g,
    (_, body) => `{ ${body.replace(/\n\s+/g, " ")} }`,
  );
  await writeFile(new URL("precons.json", targetDir), `${text}\n`);
  console.log(`Wrote ${precons.length} precons from ${decks.length} Commander records (${source.version})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.argv[2])
      throw new Error("pass the pinned MTGJSON folder, e.g. packages/deck-kit/data/precons/pins/5.3.0+20261203");
    await buildPrecons(process.argv[2]);
  } catch (error) {
    console.error(`Could not build the precon projection: ${error.message}`);
    process.exitCode = 1;
  }
}
