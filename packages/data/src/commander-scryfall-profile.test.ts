import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256File } from "./backup.js";
import {
  deriveCommanderScryfallProfile,
  readCommanderScryfallProfile,
  readCommanderScryfallProfileSource,
  type CommanderScryfallProfilePrevious,
  type CommanderScryfallProfileSource,
} from "./commander-scryfall-profile.js";
import { commanderRulesProfileArtifactSchema } from "./commander-rules-profile-store.js";

vi.mock("./backup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backup.js")>();
  return { ...actual, sha256File: vi.fn(actual.sha256File) };
});

const ids = {
  banned: "10000000-0000-4000-8000-000000000001",
  changer: "10000000-0000-4000-8000-000000000002",
  legal: "10000000-0000-4000-8000-000000000003",
  lutri: "10000000-0000-4000-8000-000000000004",
} as const;
const updatedAt = "2026-11-20T09:15:00.000Z";
const retrievedAt = "2026-11-21T12:00:00.000Z";
const contentSha256 = "c".repeat(64);

const card = (oracleId: string, name: string, commander: string, gameChanger = false) => ({
  oracle_id: oracleId,
  name,
  legalities: { commander },
  game_changer: gameChanger,
});

const cards = [
  card(ids.banned, "Banned Fixture", "banned"),
  card(ids.changer, "Changer Fixture", "legal", true),
  card(ids.legal, "Legal Fixture", "legal"),
];

/** The same snapshot before Scryfall added `game_changer`: no card carries the property. */
const cardsWithoutGameChangerField = cards.map(({ oracle_id, name, legalities }) => ({ oracle_id, name, legalities }));

const reviewedRestrictions = [{ englishName: "Lutri, the Spellchaser", restriction: "companion-only" }] as const;

const source = (overrides: Partial<CommanderScryfallProfileSource> = {}): CommanderScryfallProfileSource => ({
  archivePath: "unused.json",
  contentSha256,
  updatedAt,
  retrievedAt,
  ...overrides,
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function cardDirectory(
  contents: unknown[] | Buffer | string,
  meta: unknown = { updated_at: updatedAt, fetched_at: retrievedAt },
): Promise<{ directory: string; path: string; bytes: Buffer }> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-scryfall-profile-"));
  roots.push(directory);
  const bytes = Buffer.isBuffer(contents)
    ? contents
    : Buffer.from(typeof contents === "string" ? contents : JSON.stringify(contents), "utf8");
  const path = join(directory, "cards.json");
  await writeFile(path, bytes);
  if (meta !== null)
    await writeFile(join(directory, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta));
  return { directory, path, bytes };
}

describe("Commander Scryfall profile derivation", () => {
  it("derives a schema-valid dated artifact from the banned and Game Changers fields", () => {
    const result = deriveCommanderScryfallProfile({
      cards,
      contentSha256,
      updatedAt,
      retrievedAt,
      conditionalRestrictions: [],
    });
    expect(result.state).toBe("candidate");
    if (result.state !== "candidate") return;
    const artifact = commanderRulesProfileArtifactSchema.parse(result.artifact);
    expect(artifact.effectiveDate).toBe("2026-11-20");
    expect(artifact.sources).toEqual([
      {
        kind: "scryfall-oracle-cards",
        url: "https://api.scryfall.com/bulk-data",
        retrievedAt,
        declaredEffectiveDate: "2026-11-20",
        contentSha256,
      },
    ]);
    expect(artifact.bannedEnglishNames).toEqual(["Banned Fixture"]);
    expect(artifact.gameChangerEnglishNames).toEqual(["Changer Fixture"]);
    expect(artifact.conditionalRestrictions).toEqual([]);
  });

  it("leaves Game Changers Unknown when no card in the snapshot has the field", () => {
    const result = deriveCommanderScryfallProfile({
      cards: cardsWithoutGameChangerField,
      contentSha256,
      updatedAt,
      retrievedAt,
      conditionalRestrictions: [],
    });
    expect(result.state).toBe("candidate");
    if (result.state !== "candidate") return;
    expect(result.artifact.gameChangerEnglishNames).toBeUndefined();
  });

  it("accepts a null game_changer and treats it as the field absent", () => {
    const result = deriveCommanderScryfallProfile({
      cards: cards.map((item) => ({ ...item, game_changer: null })),
      contentSha256,
      updatedAt,
      retrievedAt,
      conditionalRestrictions: [],
    });
    expect(result).toMatchObject({ state: "candidate" });
    if (result.state !== "candidate") return;
    expect(result.artifact.gameChangerEnglishNames).toBeUndefined();
  });

  it("refuses a snapshot with no banned card", () => {
    expect(
      deriveCommanderScryfallProfile({
        cards: cards.map((item) => ({ ...item, legalities: { commander: "legal" } })),
        contentSha256,
        updatedAt,
        retrievedAt,
        conditionalRestrictions: [],
      }),
    ).toEqual({ state: "failed", reason: "archive-invalid", detail: "The snapshot has no banned card." });
  });

  it("treats a previous empty Game Changers list and an Unknown set as different", () => {
    const previous: CommanderScryfallProfilePrevious = {
      bannedEnglishNames: ["Banned Fixture"],
      gameChangerEnglishNames: [],
      conditionalRestrictions: [],
    };
    expect(
      deriveCommanderScryfallProfile({
        cards: cardsWithoutGameChangerField,
        contentSha256: "d".repeat(64),
        updatedAt: "2026-11-25T00:00:00.000Z",
        retrievedAt,
        previous,
        conditionalRestrictions: [],
      }),
    ).toMatchObject({ state: "candidate" });
    expect(
      deriveCommanderScryfallProfile({
        cards: cardsWithoutGameChangerField,
        contentSha256: "d".repeat(64),
        updatedAt: "2026-11-25T00:00:00.000Z",
        retrievedAt,
        previous: { ...previous, gameChangerEnglishNames: undefined },
        conditionalRestrictions: [],
      }),
    ).toEqual({ state: "unchanged" });
  });

  it("carries the reviewed companion-only restriction unchanged", () => {
    const result = deriveCommanderScryfallProfile({
      cards: [...cards, card(ids.lutri, "Lutri, the Spellchaser", "legal")],
      contentSha256,
      updatedAt,
      retrievedAt,
      conditionalRestrictions: reviewedRestrictions,
    });
    expect(result.state).toBe("candidate");
    if (result.state !== "candidate") return;
    expect(result.artifact.conditionalRestrictions).toEqual(reviewedRestrictions);
  });

  it("rejects a reviewed restriction that the snapshot also flat-bans", () => {
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256,
        updatedAt,
        retrievedAt,
        conditionalRestrictions: [{ englishName: "Banned Fixture", restriction: "companion-only" }],
      }),
    ).toMatchObject({ state: "failed", reason: "conditional-restriction-conflict" });
  });

  it("treats an identical set as a no-op but installs a changed Game Changers set", () => {
    const previous: CommanderScryfallProfilePrevious = {
      bannedEnglishNames: ["Banned Fixture"],
      gameChangerEnglishNames: ["Changer Fixture"],
      conditionalRestrictions: [],
    };
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256: "d".repeat(64),
        updatedAt: "2026-11-25T00:00:00.000Z",
        retrievedAt,
        previous,
        conditionalRestrictions: [],
      }),
    ).toEqual({ state: "unchanged" });
    const changed = deriveCommanderScryfallProfile({
      cards: cards.map((item) => (item.oracle_id === ids.legal ? { ...item, game_changer: true } : item)),
      contentSha256: "d".repeat(64),
      updatedAt: "2026-11-25T00:00:00.000Z",
      retrievedAt,
      previous,
      conditionalRestrictions: [],
    });
    expect(changed.state).toBe("candidate");
  });

  it("treats a changed reviewed restriction as a change, not an identical set", () => {
    const previous: CommanderScryfallProfilePrevious = {
      bannedEnglishNames: ["Banned Fixture"],
      gameChangerEnglishNames: ["Changer Fixture"],
      conditionalRestrictions: reviewedRestrictions,
    };
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256: "d".repeat(64),
        updatedAt: "2026-11-25T00:00:00.000Z",
        retrievedAt,
        previous,
        conditionalRestrictions: [],
      }),
    ).toMatchObject({ state: "candidate" });
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256: "d".repeat(64),
        updatedAt: "2026-11-25T00:00:00.000Z",
        retrievedAt,
        previous,
        conditionalRestrictions: reviewedRestrictions,
      }),
    ).toEqual({ state: "unchanged" });
  });

  it("rejects the whole candidate when a banned name maps to no Oracle ID or to several", () => {
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256,
        updatedAt,
        retrievedAt,
        conditionalRestrictions: [],
        oracleIdentities: [{ oracleId: ids.legal, name: "Some Other Card" }],
      }),
    ).toMatchObject({ state: "failed", reason: "banned-name-unresolved" });
    expect(
      deriveCommanderScryfallProfile({
        cards,
        contentSha256,
        updatedAt,
        retrievedAt,
        conditionalRestrictions: [],
        oracleIdentities: [
          { oracleId: ids.banned, name: "Banned Fixture" },
          { oracleId: ids.legal, name: "Banned Fixture" },
        ],
      }),
    ).toMatchObject({ state: "failed", reason: "banned-name-unresolved" });
  });

  it("rejects a schema-invalid card instead of treating it as not banned", () => {
    expect(
      deriveCommanderScryfallProfile({
        cards: [{ oracle_id: ids.banned, name: "Banned Fixture" }],
        contentSha256,
        updatedAt,
        retrievedAt,
        conditionalRestrictions: [],
      }),
    ).toMatchObject({ state: "failed", reason: "archive-invalid" });
  });
});

describe("Commander Scryfall card file source", () => {
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  it("reads the card file source from meta dates and hashes cards.json", async () => {
    const file = await cardDirectory(cards, { updated_at: "2026-11-20T09:15:00Z", fetched_at: "2026-11-21T12:00:00Z" });
    expect(await readCommanderScryfallProfileSource(file.directory)).toEqual({
      archivePath: file.path,
      contentSha256: sha256(file.bytes),
      updatedAt: "2026-11-20T09:15:00.000Z",
      retrievedAt: "2026-11-21T12:00:00.000Z",
    });
  });

  it("returns undefined for a missing, damaged or undated card file or meta", async () => {
    const good = await cardDirectory(cards);
    expect(await readCommanderScryfallProfileSource(join(good.directory, "missing"))).toBeUndefined();

    const missingMeta = await cardDirectory(cards, null);
    expect(await readCommanderScryfallProfileSource(missingMeta.directory)).toBeUndefined();

    const damagedMeta = await cardDirectory(cards, "{ not json");
    expect(await readCommanderScryfallProfileSource(damagedMeta.directory)).toBeUndefined();

    const invalidDate = await cardDirectory(cards, { updated_at: "not-a-date", fetched_at: retrievedAt });
    expect(await readCommanderScryfallProfileSource(invalidDate.directory)).toBeUndefined();

    const nullDate = await cardDirectory(cards, { updated_at: null, fetched_at: retrievedAt });
    expect(await readCommanderScryfallProfileSource(nullDate.directory)).toBeUndefined();

    const missingCards = await cardDirectory(cards, { updated_at: updatedAt, fetched_at: retrievedAt });
    await rm(missingCards.path);
    expect(await readCommanderScryfallProfileSource(missingCards.directory)).toBeUndefined();
  });
});

describe("Commander Scryfall card file archive", () => {
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  it("reads a hash-verified card file and derives the candidate", async () => {
    const file = await cardDirectory(cards);
    const result = await readCommanderScryfallProfile({
      source: source({ archivePath: file.path, contentSha256: sha256(file.bytes) }),
      conditionalRestrictions: [],
    });
    expect(result.state).toBe("candidate");
  });

  it("keeps the last good profile on a bad hash, a missing file, a damaged or non-array file or a schema-invalid record", async () => {
    const good = await cardDirectory(cards);
    const badHash = await readCommanderScryfallProfile({
      source: source({ archivePath: good.path, contentSha256: "e".repeat(64) }),
      conditionalRestrictions: [],
    });
    expect(badHash).toMatchObject({ state: "failed", reason: "archive-hash-mismatch" });

    const damaged = await cardDirectory("{ not json");
    const damagedResult = await readCommanderScryfallProfile({
      source: source({ archivePath: damaged.path, contentSha256: sha256(damaged.bytes) }),
      conditionalRestrictions: [],
    });
    expect(damagedResult).toMatchObject({ state: "failed", reason: "archive-invalid" });

    const nonArray = await cardDirectory(JSON.stringify({ cards }));
    const nonArrayResult = await readCommanderScryfallProfile({
      source: source({ archivePath: nonArray.path, contentSha256: sha256(nonArray.bytes) }),
      conditionalRestrictions: [],
    });
    expect(nonArrayResult).toMatchObject({ state: "failed", reason: "archive-invalid" });

    const invalid = await cardDirectory([{ oracle_id: ids.banned, name: "Banned Fixture" }]);
    const invalidResult = await readCommanderScryfallProfile({
      source: source({ archivePath: invalid.path, contentSha256: sha256(invalid.bytes) }),
      conditionalRestrictions: [],
    });
    expect(invalidResult).toMatchObject({ state: "failed", reason: "archive-invalid" });

    const missing = await readCommanderScryfallProfile({
      source: source({ archivePath: join(good.directory, "missing", "cards.json") }),
      conditionalRestrictions: [],
    });
    expect(missing).toMatchObject({ state: "failed", reason: "archive-missing" });
  });

  it("refuses a card file changed between the two hashes", async () => {
    const file = await cardDirectory(cards);
    const changed = cards.map((item) => ({ ...item, game_changer: false }));
    const mock = vi.mocked(sha256File);
    mock
      .mockImplementationOnce(async (path) => {
        const digest = sha256(file.bytes);
        await writeFile(path, JSON.stringify(changed));
        return digest;
      })
      .mockImplementationOnce(async () => sha256(Buffer.from(JSON.stringify(changed), "utf8")));
    const result = await readCommanderScryfallProfile({
      source: source({ archivePath: file.path, contentSha256: sha256(file.bytes) }),
      conditionalRestrictions: [],
    });
    expect(result).toMatchObject({ state: "failed", reason: "archive-hash-mismatch" });
  });
});
