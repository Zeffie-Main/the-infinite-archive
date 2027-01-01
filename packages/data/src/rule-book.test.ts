import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadRuleBook, RULE_BOOK_FILENAME, RULES_PAGE_URL, readRuleBook } from "./rule-book.js";
import { type FetchImplementation, SCRYFALL_USER_AGENT } from "./scryfall-client.js";

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mtg-rule-book-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function authoredRuleBook(date = "November 6, 2026"): string {
  const lines = [
    "Magic: The Gathering Comprehensive Rules",
    "",
    `These rules are effective as of ${date}.`,
    "",
    "Introduction",
    "",
    "An authored rule text for the rule book downloader.",
    "",
    "Contents",
    "",
    "1. Game Concepts",
    "100. General",
    "101. The Magic Golden Rules",
    "7. Additional Rules",
    "704. State-Based Actions",
    "",
    "Glossary",
    " ",
    "Credits",
    " ",
    "1. Game Concepts",
    "",
    "100. General",
    "",
    "100.1. A base rule with an example.",
    "Example: An authored example.",
    "     A continuation joins the example before it.",
    "100.1a A subrule. See rule 704.5aa and section 7.",
    "",
    "100.2. A continuation joins this rule.",
    "An unrecognized line joins the previous rule.",
    "",
  ];
  for (let number = 3; number <= 2_020; number += 1) lines.push(`100.${number}. Generated rule ${number}.`, "");
  lines.push(
    "101. The Magic Golden Rules",
    "",
    "101.1. Cards take precedence.",
    "",
    "7. Additional Rules",
    "",
    "704. State-Based Actions",
    "",
    "704.5aa A subrule with two letters.",
    "",
    "Glossary",
    "",
    "Abandon",
    "To turn a face-up ongoing scheme card face down. See rule 100.1.",
    "",
  );
  for (let number = 1; number <= 310; number += 1)
    lines.push(`Term ${number}`, `Definition for Term ${number}. See section 7.`, "");
  lines.push("Zone-Change Triggers", "Trigger events that change zones. See rule 704.5aa.", "");
  lines.push("Credits", "", "Authored credits.", "", `These rules are effective as of ${date}.`, "");
  return `${lines.join("\r\n")}\r\n`;
}

const ruleBookLink = "https://media.wizards.com/2026/downloads/MagicCompRules 20261106.txt";
const encodedLink = "https://media.wizards.com/2026/downloads/MagicCompRules%2020261106.txt";
const rulesPage = `<html><body><a href="${ruleBookLink}">Comprehensive Rules</a></body></html>`;

function mockFetch(
  options: {
    page?: () => Response | Promise<Response>;
    rules?: (url: string, init?: RequestInit) => Response | Promise<Response>;
    seen?: Array<{ url: string; init?: RequestInit }>;
  } = {},
): FetchImplementation {
  return async (input, init) => {
    const url = String(input);
    options.seen?.push({ url, init });
    if (url === RULES_PAGE_URL) return options.page ? options.page() : new Response(rulesPage);
    if (url === encodedLink)
      return options.rules ? options.rules(url, init) : new Response(Buffer.from(authoredRuleBook(), "utf8"));
    throw new Error(`unexpected fetch ${url}`);
  };
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

describe("rule book storage", () => {
  it("reports missing and unreadable files and caches parsed books by size and modified time", async () => {
    const root = await tempRoot();
    expect(await readRuleBook(root)).toEqual({ state: "missing" });

    const path = join(root, RULE_BOOK_FILENAME);
    await writeFile(path, "not rules", "utf8");
    expect(await readRuleBook(root)).toEqual({ state: "unreadable" });

    const firstText = authoredRuleBook("November 6, 2026");
    await writeFile(path, firstText, "utf8");
    const first = await readRuleBook(root);
    expect(first.state).toBe("ready");
    if (first.state !== "ready") throw new Error("Expected ready");
    expect(first.book.effectiveDate).toBe("2026-11-06");
    expect(first.book.glossary[0]?.term).toBe("Abandon");
    expect(await readRuleBook(root)).toBe(first);

    const secondText = authoredRuleBook("November 7, 2026");
    expect(Buffer.byteLength(secondText, "utf8")).toBe(Buffer.byteLength(firstText, "utf8"));
    await writeFile(path, secondText, "utf8");
    await utimes(path, new Date(), new Date(Date.now() + 2_000));
    const changed = await readRuleBook(root);
    expect(changed.state).toBe("ready");
    if (changed.state !== "ready") throw new Error("Expected ready");
    expect(changed.book.effectiveDate).toBe("2026-11-07");
  });

  it("downloads, validates and replaces the saved rules, then reports an unchanged check", async () => {
    const root = await tempRoot();
    const oldBytes = Buffer.from(authoredRuleBook("November 5, 2026"), "utf8");
    await writeFile(join(root, RULE_BOOK_FILENAME), oldBytes);
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = mockFetch({ seen });

    const downloaded = await downloadRuleBook({ dataRoot: root, fetch: fetchImpl });
    expect(downloaded.changed).toBe(true);
    expect(downloaded.book.effectiveDate).toBe("2026-11-06");
    expect(Number.isNaN(Date.parse(downloaded.downloadedAt))).toBe(false);
    expect(seen.map((entry) => entry.url)).toEqual([RULES_PAGE_URL, encodedLink]);
    const headers = new Headers(seen[0]!.init?.headers);
    expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
    expect(JSON.stringify(seen)).not.toContain(root);

    const saved = await readFile(join(root, RULE_BOOK_FILENAME), "utf8");
    expect(saved).toBe(authoredRuleBook());
    expect(await readdir(root)).toEqual([RULE_BOOK_FILENAME]);

    const unchanged = await downloadRuleBook({ dataRoot: root, fetch: mockFetch() });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.book.effectiveDate).toBe("2026-11-06");
    expect(await readFile(join(root, RULE_BOOK_FILENAME), "utf8")).toBe(authoredRuleBook());
  });

  it("allows redirects only to wizards.com hosts", async () => {
    const root = await tempRoot();
    const oldBytes = Buffer.from("old rules\n", "utf8");
    await writeFile(join(root, RULE_BOOK_FILENAME), oldBytes);
    const seen: string[] = [];
    const fetchImpl: FetchImplementation = async (input, init) => {
      const url = String(input);
      seen.push(url);
      if (url === RULES_PAGE_URL)
        return new Response(null, { status: 302, headers: { location: "https://example.com/rules" } });
      throw new Error(`unexpected fetch ${url} ${init?.redirect}`);
    };
    await expect(downloadRuleBook({ dataRoot: root, fetch: fetchImpl })).rejects.toThrow();
    expect(seen).toEqual([RULES_PAGE_URL]);
    expect(await readFile(join(root, RULE_BOOK_FILENAME))).toEqual(oldBytes);
    expect(await readdir(root)).toEqual([RULE_BOOK_FILENAME]);

    const redirected: string[] = [];
    const allowed: FetchImplementation = async (input) => {
      const url = String(input);
      redirected.push(url);
      if (url === RULES_PAGE_URL)
        return new Response(null, { status: 302, headers: { location: "/en/rules-current" } });
      if (url === "https://magic.wizards.com/en/rules-current") return new Response(rulesPage);
      if (url === encodedLink) return new Response(Buffer.from(authoredRuleBook(), "utf8"));
      throw new Error(`unexpected fetch ${url}`);
    };
    const result = await downloadRuleBook({ dataRoot: root, fetch: allowed });
    expect(result.changed).toBe(true);
    expect(redirected).toEqual([RULES_PAGE_URL, "https://magic.wizards.com/en/rules-current", encodedLink]);
  });

  it("keeps the old file byte for byte on a missing, foreign or insecure link", async () => {
    const root = await tempRoot();
    const oldBytes = Buffer.from(authoredRuleBook("November 5, 2026"), "utf8");
    const path = join(root, RULE_BOOK_FILENAME);
    await writeFile(path, oldBytes);
    const cases = [
      '<html><body><a href="https://media.wizards.com/2026/downloads/other.txt">Other</a></body></html>',
      '<html><body><a href="https://evil.example/2026/downloads/MagicCompRules%2020261106.txt">Rules</a></body></html>',
      '<html><body><a href="https://media.wizards.com.evil.example/MagicCompRules.txt">Rules</a></body></html>',
      '<html><body><a href="http://media.wizards.com/2026/downloads/MagicCompRules%2020261106.txt">Rules</a></body></html>',
      '<html><body><a href="https://media.wizards.com/a/MagicCompRules.txt">One</a><a href="https://media.wizards.com/b/MagicCompRules.txt">Two</a></body></html>',
    ];
    for (const page of cases) {
      const seen: string[] = [];
      const fetchImpl: FetchImplementation = async (input) => {
        const url = String(input);
        seen.push(url);
        if (url === RULES_PAGE_URL) return new Response(page);
        throw new Error(`unexpected fetch ${url}`);
      };
      await expect(downloadRuleBook({ dataRoot: root, fetch: fetchImpl })).rejects.toThrow();
      expect(seen).toEqual([RULES_PAGE_URL]);
      expect(await readFile(path)).toEqual(oldBytes);
      expect(await readdir(root)).toEqual([RULE_BOOK_FILENAME]);
    }
  });

  it("keeps the old file byte for byte on size, encoding, parse and network failures", async () => {
    const root = await tempRoot();
    const oldBytes = Buffer.from(authoredRuleBook("November 5, 2026"), "utf8");
    const path = join(root, RULE_BOOK_FILENAME);
    await writeFile(path, oldBytes);
    const failures: Array<[string, FetchImplementation]> = [
      [
        "too large",
        mockFetch({
          rules: () =>
            new Response(new Uint8Array(5 * 1024 * 1024 + 1), {
              headers: { "content-type": "text/plain" },
            }),
        }),
      ],
      [
        "declared too large",
        mockFetch({ rules: () => new Response("tiny", { headers: { "content-length": "5242881" } }) }),
      ],
      ["wrong encoding", mockFetch({ rules: () => new Response(new Uint8Array([0xff, 0xfe, 0xfd, 0x80])) })],
      ["unparsable", mockFetch({ rules: () => new Response("not a rule book") })],
      [
        "network failure",
        mockFetch({
          page: () => {
            throw new TypeError("offline");
          },
        }),
      ],
      [
        "text network failure",
        mockFetch({
          rules: () => {
            throw new TypeError("offline");
          },
        }),
      ],
      [
        "foreign redirect",
        mockFetch({
          rules: () => new Response(null, { status: 302, headers: { location: "https://evil.example/rules.txt" } }),
        }),
      ],
    ];
    for (const [label, fetchImpl] of failures) {
      let error: unknown;
      try {
        await downloadRuleBook({ dataRoot: root, fetch: fetchImpl });
      } catch (caught) {
        error = caught;
      }
      expect(error, label).toBeInstanceOf(Error);
      expect(isAbort(error), label).toBe(false);
      expect(await readFile(path), label).toEqual(oldBytes);
      expect(await readdir(root), label).toEqual([RULE_BOOK_FILENAME]);
    }
  });
});
