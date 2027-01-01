import { copyFile, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCards } from "../../../../packages/deck-kit/lib/data.mjs";
import { analyzeCommanderList } from "./analyze.js";

vi.mock("../../../../packages/deck-kit/lib/data.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../packages/deck-kit/lib/data.mjs")>();
  return { ...actual, parseCards: vi.fn(actual.parseCards) };
});

const fixtureCards = fileURLToPath(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url));
const listText = ["Commander", "1 Atraxa, Grand Unifier", "Deck", "1 Sol Ring"].join("\n");
const tempDirs: string[] = [];
const parseCardsMock = vi.mocked(parseCards);

async function fixtureDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "deck-kit-card-cache-"));
  tempDirs.push(dir);
  await copyFile(fixtureCards, join(dir, "cards.json"));
  return dir;
}

function input(cardDataDir: string) {
  return { listText, profileId: "commander" as const, cardDataDir };
}

beforeEach(() => {
  parseCardsMock.mockClear();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("deck-kit card data cache", () => {
  it("parses cards.json once for two requests on an unchanged directory", async () => {
    const dir = await fixtureDir();
    const first = await analyzeCommanderList(input(dir));
    const second = await analyzeCommanderList(input(dir));

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(parseCardsMock).toHaveBeenCalledTimes(1);
  });

  it("reloads cards.json when its size changes", async () => {
    const dir = await fixtureDir();
    const first = await analyzeCommanderList(input(dir));
    if (first.status !== "ok") throw new Error(`expected ok, got ${first.status}`);

    const file = join(dir, "cards.json");
    await writeFile(file, `${await readFile(file, "utf8")}\n`, "utf8");

    const second = await analyzeCommanderList(input(dir));
    if (second.status !== "ok") throw new Error(`expected ok, got ${second.status}`);
    expect(parseCardsMock).toHaveBeenCalledTimes(2);
    expect(second.pins.cardData.sha256).not.toBe(first.pins.cardData.sha256);
  });

  it("reloads cards.json when only its mtime changes", async () => {
    const dir = await fixtureDir();
    const first = await analyzeCommanderList(input(dir));
    if (first.status !== "ok") throw new Error(`expected ok, got ${first.status}`);

    const file = join(dir, "cards.json");
    const touched = new Date(Date.now() + 60_000);
    await utimes(file, touched, touched);

    const second = await analyzeCommanderList(input(dir));
    if (second.status !== "ok") throw new Error(`expected ok, got ${second.status}`);
    expect(parseCardsMock).toHaveBeenCalledTimes(2);
    expect(second.pins.cardData.sha256).toBe(first.pins.cardData.sha256);
  });

  it("returns missing-card-cache after a cached cards.json is deleted", async () => {
    const dir = await fixtureDir();
    expect((await analyzeCommanderList(input(dir))).status).toBe("ok");

    await rm(join(dir, "cards.json"));

    expect(await analyzeCommanderList(input(dir))).toEqual({ status: "missing-card-cache" });
  });
});
