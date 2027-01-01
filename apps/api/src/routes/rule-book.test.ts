import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchImplementation } from "@mtg-tool/data";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";

const RULES_PAGE_URL = "https://magic.wizards.com/en/rules";
const ENCODED_LINK = "https://media.wizards.com/2026/downloads/MagicCompRules%2020261106.txt";
const PAGE = `<html><body><a href="https://media.wizards.com/2026/downloads/MagicCompRules 20261106.txt">Rules</a></body></html>`;

const roots: string[] = [];
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function authoredRuleBook(date = "November 6, 2026"): string {
  const lines = [
    "Magic: The Gathering Comprehensive Rules",
    "",
    `These rules are effective as of ${date}.`,
    "",
    "Contents",
    "",
    "1. Game Concepts",
    "100. General",
    "",
    "Glossary",
    " ",
    "Credits",
    " ",
    "1. Game Concepts",
    "",
    "100. General",
    "",
    "100.1. A rule. See rule 100.1a.",
    "Example: An authored example.",
    "     A continuation joins the example before it.",
    "100.1a A subrule.",
    "",
  ];
  for (let number = 2; number <= 2_020; number += 1) lines.push(`100.${number}. Generated rule ${number}.`, "");
  lines.push("Glossary", "", "Abandon", "A definition. See rule 100.1.", "");
  for (let number = 1; number <= 310; number += 1)
    lines.push(`Term ${number}`, `Definition for Term ${number}. See section 1.`, "");
  lines.push("Zone-Change Triggers", "Trigger events that change zones.", "");
  lines.push("Credits", "", "Authored credits.", "", `These rules are effective as of ${date}.`, "");
  return `${lines.join("\r\n")}\r\n`;
}

function mockFetch(options: { rules?: () => Promise<Response> | Response; seen?: string[] } = {}): FetchImplementation {
  return async (input) => {
    const url = String(input);
    options.seen?.push(url);
    if (url === RULES_PAGE_URL) return new Response(PAGE);
    if (url === ENCODED_LINK)
      return options.rules ? options.rules() : new Response(Buffer.from(authoredRuleBook(), "utf8"));
    throw new Error(`unexpected fetch ${url}`);
  };
}

async function setup(fetchImpl?: FetchImplementation) {
  const root = await mkdtemp(join(tmpdir(), "mtg-rule-route-"));
  roots.push(root);
  const dataRoot = join(root, "data");
  app = await buildApp({
    serveWeb: false,
    imageCacheDirectory: false,
    catalogDatabasePath: join(root, "main.sqlite"),
    catalogWorkingDirectory: root,
    backupDirectory: join(root, "backups"),
    ruleBookRoot: dataRoot,
    ...(fetchImpl ? { ruleBookFetch: fetchImpl } : {}),
  });
  const health = (await app.inject({ method: "GET", url: "/api/health" })).json() as { writeToken: string };
  const headers = {
    origin: "http://127.0.0.1:4310",
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.writeToken,
  };
  return { root, dataRoot, headers };
}

describe("rule book routes", () => {
  it("reports missing, ready and unreadable saved rules and their status", async () => {
    const { dataRoot } = await setup();
    const missing = await app!.inject({ url: "/api/rule-book" });
    expect(missing.statusCode).toBe(200);
    expect(missing.headers["cache-control"]).toBe("no-store");
    expect(missing.json()).toEqual({ state: "missing" });
    expect((await app!.inject({ url: "/api/rule-book/status" })).json()).toEqual({ state: "missing" });

    await mkdir(dataRoot, { recursive: true });
    const path = join(dataRoot, "rule-book.txt");
    await writeFile(path, "not rules", "utf8");
    expect((await app!.inject({ url: "/api/rule-book" })).json()).toEqual({ state: "unreadable" });
    expect((await app!.inject({ url: "/api/rule-book/status" })).json()).toEqual({ state: "unreadable" });

    await writeFile(path, authoredRuleBook("November 7, 2026"), "utf8");
    const ready = (await app!.inject({ url: "/api/rule-book" })).json() as {
      state: string;
      downloadedAt: string;
      book: { effectiveDate: string; sections: unknown[]; glossary: unknown[] };
    };
    expect(ready.state).toBe("ready");
    expect(ready.book.effectiveDate).toBe("2026-11-07");
    expect(ready.book.sections).toHaveLength(1);
    expect(ready.book.glossary).toHaveLength(312);
    expect(Number.isNaN(Date.parse(ready.downloadedAt))).toBe(false);
    const status = (await app!.inject({ url: "/api/rule-book/status" })).json();
    expect(status).toEqual({
      state: "ready",
      effectiveDate: "2026-11-07",
      downloadedAt: ready.downloadedAt,
    });
  });

  it("guards the download write and returns a plain 502 sentence on failure", async () => {
    const { dataRoot, headers } = await setup(
      mockFetch({
        rules: () => {
          throw new TypeError("offline");
        },
      }),
    );
    const writes = [
      { headers: { ...headers, origin: "https://attacker.example" }, payload: {} },
      { headers: { ...headers, "x-mtg-tool-write-token": "wrong" }, payload: {} },
      { headers: { ...headers, "content-type": "text/plain" }, payload: "{}" },
    ];
    for (const write of writes) {
      expect((await app!.inject({ method: "POST", url: "/api/rule-book/download", ...write })).statusCode).toBe(
        write.headers["content-type"] === "text/plain" ? 415 : 403,
      );
    }
    expect((await app!.inject({ url: "/api/rule-book" })).json()).toEqual({ state: "missing" });

    await mkdir(dataRoot, { recursive: true });
    await writeFile(join(dataRoot, "rule-book.txt"), authoredRuleBook("November 6, 2026"), "utf8");
    const failed = await app!.inject({ method: "POST", url: "/api/rule-book/download", headers, payload: {} });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toEqual({
      error: "The rules couldn't be downloaded. Check your internet connection and try again.",
    });
    const stillReady = (await app!.inject({ url: "/api/rule-book" })).json() as { book: { effectiveDate: string } };
    expect(stillReady.book.effectiveDate).toBe("2026-11-06");
  });

  it("shares one download run between two concurrent requests", async () => {
    let releaseRules!: (response: Response) => void;
    let markRulesStarted!: () => void;
    const rulesStarted = new Promise<void>((resolve) => {
      markRulesStarted = resolve;
    });
    const rules = new Promise<Response>((resolve) => {
      releaseRules = resolve;
    });
    const seen: string[] = [];
    const fetchImpl: FetchImplementation = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url === RULES_PAGE_URL) return new Response(PAGE);
      if (url === ENCODED_LINK) {
        markRulesStarted();
        return rules;
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const { headers } = await setup(fetchImpl);
    const first = app!.inject({ method: "POST", url: "/api/rule-book/download", headers, payload: {} });
    await rulesStarted;
    const second = app!.inject({ method: "POST", url: "/api/rule-book/download", headers, payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseRules(new Response(Buffer.from(authoredRuleBook(), "utf8")));
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    expect(firstResponse.statusCode).toBe(200);
    expect(secondResponse.statusCode).toBe(200);
    expect(firstResponse.json()).toEqual(secondResponse.json());
    expect((firstResponse.json() as { changed: boolean }).changed).toBe(true);
    expect(seen).toEqual([RULES_PAGE_URL, ENCODED_LINK]);
  });
});
