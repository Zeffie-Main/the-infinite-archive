// @vitest-environment happy-dom
import type { RuleBook } from "@mtg-tool/shared";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAppRoute } from "../navigation.js";
import { RuleBookScreen } from "./rule-book-screen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RuleBookReadResponse =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ready"; downloadedAt: string; book: RuleBook };

type PostHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

let root: Root | null = null;
let container: HTMLDivElement;
let currentRead: RuleBookReadResponse;
let postHandler: PostHandler;
let requests: Array<{ path: string; method: string; headers: Headers; body: string | undefined }>;
let scrollTo: ReturnType<typeof vi.fn>;

function makeBook(extraNeedles = 0): RuleBook {
  return {
    effectiveDate: "2026-11-06",
    sections: [
      {
        number: "1",
        title: "Game Concepts",
        topics: [
          {
            number: "100",
            title: "General",
            rules: [
              {
                number: "100.1",
                text: "These rules apply. See rule 702.19, rule 207.2c and section 7.",
                examples: ["An example mentions rule 702.19b."],
              },
              {
                number: "100.2",
                text: "A creature with forest walk can be blocked.",
                examples: [],
              },
              {
                number: "100.3",
                text: "See rules 702, 207, and 704. See rules 702 and 207. See rules 702 or 207. See rules 702, 207, or 704. See rules 702, 703, and 704.",
                examples: [],
              },
              {
                number: "100.4",
                text: "See rules 201.2a–b. It deals 21 or more combat damage. See rule 704. 903 cards.",
                examples: [],
              },
              ...Array.from({ length: extraNeedles }, (_, index) => ({
                number: `100.${index + 20}`,
                text: `Needle rule ${index + 1}.`,
                examples: [],
              })),
            ],
          },
          {
            number: "101",
            title: "The Magic Golden Rules",
            rules: [{ number: "101.1", text: "Cards take precedence.", examples: [] }],
          },
        ],
      },
      {
        number: "2",
        title: "Parts of a Card",
        topics: [
          {
            number: "201",
            title: "Name",
            rules: [
              { number: "201.2a", text: "Name rule.", examples: [] },
              { number: "201.3", text: "Interchangeable names.", examples: [] },
            ],
          },
          {
            number: "207",
            title: "Text Box",
            rules: [{ number: "207.2c", text: "Text box text.", examples: [] }],
          },
        ],
      },
      {
        number: "7",
        title: "Additional Rules",
        topics: [
          {
            number: "702",
            title: "Keyword Abilities",
            rules: [
              { number: "702.19", text: "This is a keyword ability.", examples: [] },
              { number: "702.19b", text: "A subrule about flying.", examples: [] },
            ],
          },
          {
            number: "704",
            title: "State-Based Actions",
            rules: [{ number: "704.5aa", text: "Two letters in a subrule.", examples: [] }],
          },
          {
            number: "903",
            title: "Commander",
            rules: [{ number: "903.1", text: "Commander rule.", examples: [] }],
          },
        ],
      },
    ],
    glossary: [
      { term: "Abandon", text: "A definition. See rule 100.1." },
      { term: "Ability", text: "A kind of ability." },
      { term: "Forest walk", text: "A forest walk ability. See section 7." },
      { term: "Zone-Change Triggers", text: "Trigger events that change zones." },
    ],
  };
}

function ready(book = makeBook()): RuleBookReadResponse {
  return { state: "ready", downloadedAt: "2026-12-29T12:00:00.000Z", book };
}

const tick = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  });

function Shell() {
  const [route, setRoute] = useState(() => parseAppRoute(window.location.hash));
  useEffect(() => {
    const update = () => setRoute(parseAppRoute(window.location.hash));
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route.view === "rule-book" ? <RuleBookScreen route={route} writeToken="token" /> : null;
}

async function render() {
  await act(async () => root!.render(<Shell />));
  await tick();
}

const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => (candidate.textContent ?? "").trim() === name,
  );
const link = (name: string) =>
  [...container.querySelectorAll<HTMLAnchorElement>("a")].find(
    (candidate) => (candidate.textContent ?? "").trim() === name,
  );
const searchInput = () => container.querySelector<HTMLInputElement>("#rule-book-search");

const setQuery = async (value: string) => {
  const input = searchInput()!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

async function enterQuery(value: string) {
  await setQuery(value);
  const input = searchInput()!;
  await act(async () => {
    input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await tick();
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  requests = [];
  currentRead = ready();
  postHandler = () =>
    Response.json({
      state: "ready",
      downloadedAt: "2026-12-29T12:00:00.000Z",
      book: makeBook(),
      changed: true,
    });
  scrollTo = vi.fn();
  Object.defineProperty(window, "scrollTo", { value: scrollTo, writable: true, configurable: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://127.0.0.1");
      const method = init?.method ?? "GET";
      requests.push({
        path: url.pathname,
        method,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.pathname === "/api/rule-book" && method === "GET") return Response.json(currentRead);
      if (url.pathname === "/api/rule-book/download" && method === "POST") return postHandler(url, init);
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("RuleBookScreen", () => {
  it("shows the missing download wording and source but no search field", async () => {
    currentRead = { state: "missing" };
    window.location.hash = "#rule-book";
    await render();
    expect(container.querySelector("#rule-book-title")?.textContent).toBe("Rule book");
    expect(container.textContent).toContain("Wizards' official rules, about 1 MB. After this they work offline.");
    expect(container.textContent).toContain("Source: Wizards of the Coast, magic.wizards.com/rules");
    const download = button("Download the rule book");
    expect(download?.className).toContain("primary-button");
    expect(searchInput()).toBeNull();
    expect(button("Check for new rules")).toBeUndefined();
  });

  it("shows the dated heading, search field, linked rules and the secondary check button when ready", async () => {
    window.location.hash = "#rule-book";
    await render();
    expect(container.textContent).toContain("Rules from November 6, 2026.");
    const check = button("Check for new rules");
    expect(check?.className).toContain("secondary-button");
    expect(button("Download the rule book")).toBeUndefined();
    expect(container.querySelector('label[for="rule-book-search"]')?.textContent).toBe("Search the rules");
    expect(searchInput()!.placeholder).toBe("Search the rules");
    expect(container.querySelector("[aria-label='Rule book contents']")?.textContent).toBe(
      "1. Game Concepts100 General101 The Magic Golden Rules2. Parts of a Card7. Additional RulesGlossary",
    );
    expect(container.querySelector("#rule-book-topic-heading")?.textContent).toBe("100 General");
    expect(container.querySelector('[data-rule-number="100.1"]')?.textContent).toContain(
      "These rules apply. See rule 702.19, rule 207.2c and section 7.Example: An example mentions rule 702.19b.",
    );
    expect(link("702.19")?.getAttribute("href")).toBe("#rule-book/702.19");
    expect(link("rule 702.19")).toBeUndefined();
    expect(link("207.2c")?.getAttribute("href")).toBe("#rule-book/207.2c");
    expect(link("section 7")?.getAttribute("href")).toBe("#rule-book/702");
    expect(link("Glossary")?.getAttribute("href")).toBe("#rule-book/glossary");
    expect(container.querySelector('[data-rule-number="100.1"] a[href="#rule-book/702.19b"]')?.textContent).toBe(
      "702.19b",
    );

    const ruleLinks = (number: string) =>
      [...container.querySelectorAll<HTMLAnchorElement>(`[data-rule-number="${number}"] a`)].map((anchor) => [
        anchor.textContent,
        anchor.getAttribute("href"),
      ]);
    expect(ruleLinks("100.3")).toEqual([
      ["702", "#rule-book/702"],
      ["207", "#rule-book/207"],
      ["704", "#rule-book/704"],
      ["702", "#rule-book/702"],
      ["207", "#rule-book/207"],
      ["702", "#rule-book/702"],
      ["207", "#rule-book/207"],
      ["702", "#rule-book/702"],
      ["207", "#rule-book/207"],
      ["704", "#rule-book/704"],
      ["702", "#rule-book/702"],
      ["704", "#rule-book/704"],
    ]);
    expect(container.querySelector('[data-rule-number="100.3"]')?.textContent).toContain("703");
    expect(ruleLinks("100.4")).toEqual([
      ["201.2a", "#rule-book/201.2a"],
      ["704", "#rule-book/704"],
    ]);
    expect(container.querySelector('[data-rule-number="100.4"]')?.textContent).toContain(
      "See rules 201.2a–b. It deals 21 or more combat damage. See rule 704. 903 cards.",
    );
    expect(link("903")).toBeUndefined();
    expect(link("21")).toBeUndefined();
    expect(link("201.2b")).toBeUndefined();
  });

  it("downloads, disables the button while running and recovers an unreadable file", async () => {
    currentRead = { state: "unreadable" };
    window.location.hash = "#rule-book";
    await render();
    expect(container.textContent).toContain("The saved rules can't be read. Download them again.");
    expect(searchInput()).toBeNull();
    let release!: (response: Response) => void;
    postHandler = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    await act(async () => button("Download the rule book")!.click());
    const downloading = button("Downloading");
    expect(downloading).toBeTruthy();
    expect(downloading?.disabled).toBe(true);
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.path).toBe("/api/rule-book/download");
    expect(requests.at(-1)?.headers.get("x-mtg-tool-write-token")).toBe("token");
    expect(requests.at(-1)?.body).toBe("{}");
    release(
      Response.json({
        state: "ready",
        downloadedAt: "2026-12-29T12:00:00.000Z",
        book: makeBook(),
        changed: true,
      }),
    );
    await tick();
    expect(container.textContent).not.toContain("The saved rules can't be read.");
    expect(container.textContent).toContain("Rules from November 6, 2026.");
    expect(searchInput()).toBeTruthy();
    expect(button("Check for new rules")?.className).toContain("secondary-button");
  });

  it("reports an unchanged check as status, a failed check as an alert, and keeps the old book readable", async () => {
    window.location.hash = "#rule-book/702.19";
    await render();
    scrollTo.mockClear();
    postHandler = () =>
      Response.json({
        state: "ready",
        downloadedAt: "2026-12-29T12:00:00.000Z",
        book: makeBook(),
        changed: false,
      });
    await act(async () => button("Check for new rules")!.click());
    await tick();
    const notice = container.querySelector(".rule-book-notice");
    expect(notice?.textContent).toBe("These are the newest rules.");
    expect(notice?.getAttribute("role")).toBe("status");
    expect(scrollTo).not.toHaveBeenCalled();

    postHandler = () => Response.json({ error: "offline" }, { status: 502 });
    await act(async () => button("Check for new rules")!.click());
    await tick();
    const error = container.querySelector(".rule-book-error");
    expect(error?.textContent).toBe("The rules couldn't be downloaded. Check your internet connection and try again.");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(container.textContent).toContain("Rules from November 6, 2026.");
    expect(container.querySelector('[data-rule-number="702.19"]')).toBeTruthy();
    expect(button("Check for new rules")).toBeTruthy();
  });

  it("opens sections, topics and the glossary from contents", async () => {
    window.location.hash = "#rule-book";
    await render();
    const sectionButton = (name: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".rule-book-section-button")].find(
        (candidate) => (candidate.textContent ?? "").trim() === name,
      );
    expect(sectionButton("1. Game Concepts")?.getAttribute("aria-expanded")).toBe("true");
    expect(sectionButton("7. Additional Rules")?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => sectionButton("7. Additional Rules")!.click());
    await tick();
    expect(window.location.hash).toBe("#rule-book/702");
    expect(container.querySelector("#rule-book-topic-heading")?.textContent).toBe("702 Keyword Abilities");
    expect(container.querySelector("#rule-book-topic-heading")?.classList.contains("rule-book-target")).toBe(false);
    expect(sectionButton("7. Additional Rules")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".rule-book-topic-link[aria-current='page']")?.textContent).toBe(
      "702 Keyword Abilities",
    );
    const glossary = link("Glossary")!;
    await act(async () => glossary.click());
    await tick();
    expect(window.location.hash).toBe("#rule-book/glossary");
    expect(container.querySelector("#rule-book-glossary-heading")?.textContent).toBe("Glossary");
    expect(container.querySelector(".rule-book-glossary-entry dt")?.textContent).toBe("Abandon");
    expect(container.querySelector(".rule-book-glossary-link")?.getAttribute("aria-current")).toBe("page");
  });

  it("follows a rule link, focuses and tints the rule without a second frame, and Browser Back returns", async () => {
    window.location.hash = "#rule-book";
    await render();
    const ruleLink = link("702.19")!;
    expect(ruleLink.getAttribute("href")).toBe("#rule-book/702.19");
    await act(async () => ruleLink.click());
    await tick();
    expect(window.location.hash).toBe("#rule-book/702.19");
    const rule = container.querySelector<HTMLElement>('[data-rule-number="702.19"]')!;
    expect(document.activeElement).toBe(rule);
    expect(rule.classList.contains("rule-book-target")).toBe(true);
    expect(container.querySelector("#rule-book-topic-heading")?.classList.contains("rule-book-target")).toBe(false);
    expect(scrollTo).toHaveBeenCalled();
    expect(container.querySelector("#rule-book-topic-heading")?.textContent).toBe("702 Keyword Abilities");

    await act(async () => window.history.back());
    await tick();
    await tick();
    expect(window.location.hash).toBe("#rule-book");
    expect(container.querySelector("#rule-book-topic-heading")?.textContent).toBe("100 General");
    expect(container.querySelector('[data-rule-number="702.19"]')).toBeNull();
  });

  it("opens a glossary term from a search result, focuses and tints it, and shows an unknown term from the top", async () => {
    window.location.hash = "#rule-book";
    await render();
    await enterQuery("FOREST WALK");
    const glossaryResult = [...container.querySelectorAll<HTMLAnchorElement>(".rule-book-result-link")][1]!;
    expect(glossaryResult.getAttribute("href")).toBe("#rule-book/glossary/Forest%20walk");
    await act(async () => glossaryResult.click());
    await tick();
    expect(window.location.hash).toBe("#rule-book/glossary/Forest%20walk");
    const entry = container.querySelector<HTMLElement>('[data-glossary-term="Forest walk"]')!;
    expect(document.activeElement).toBe(entry);
    expect(entry.classList.contains("rule-book-target")).toBe(true);
    expect(scrollTo).toHaveBeenCalled();

    scrollTo.mockClear();
    window.location.hash = "#rule-book/glossary/Unknown";
    await tick();
    await tick();
    expect(container.querySelector("#rule-book-glossary-heading")?.textContent).toBe("Glossary");
    expect(container.querySelector(".rule-book-glossary-entry.rule-book-target")).toBeNull();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0 });
  });

  it("keeps focus in the search field while typing with a target in the address", async () => {
    window.location.hash = "#rule-book/201.3";
    await render();
    expect(document.activeElement).toBe(container.querySelector('[data-rule-number="201.3"]'));
    const input = searchInput()!;
    await act(async () => input.focus());
    await enterQuery("damage");
    expect(document.activeElement).toBe(input);
    expect(container.querySelector(".rule-book-search-results")).toBeTruthy();
    await setQuery("damages");
    await tick();
    expect(document.activeElement).toBe(input);
    expect(container.querySelector('[data-rule-number="201.3"]')).toBeTruthy();
  });

  it("scrolls to the target when Browser Back leaves search results", async () => {
    window.history.replaceState(null, "", "/#rule-book/100");
    await render();
    window.location.hash = "#rule-book/201.3";
    await tick();
    await tick();
    expect(document.activeElement).toBe(container.querySelector('[data-rule-number="201.3"]'));
    const input = searchInput()!;
    await act(async () => input.focus());
    await enterQuery("damage");
    expect(container.querySelector(".rule-book-search-results")).toBeTruthy();
    scrollTo.mockClear();
    await act(async () => window.history.back());
    await tick();
    await tick();
    expect(window.location.hash).toBe("#rule-book/100");
    const heading = container.querySelector<HTMLElement>("#rule-book-topic-heading")!;
    expect(heading.textContent).toBe("100 General");
    expect(document.activeElement).toBe(heading);
    expect(scrollTo).toHaveBeenCalled();
  });

  it("jumps on a rule or topic number and reports an unknown number", async () => {
    window.location.hash = "#rule-book";
    await render();
    await enterQuery("702.19b");
    expect(window.location.hash).toBe("#rule-book/702.19b");
    const rule = container.querySelector<HTMLElement>('[data-rule-number="702.19b"]')!;
    expect(document.activeElement).toBe(rule);
    expect(rule.classList.contains("rule-book-target")).toBe(true);
    expect(container.querySelector("#rule-book-topic-heading")?.textContent).toBe("702 Keyword Abilities");

    await enterQuery("702");
    expect(window.location.hash).toBe("#rule-book/702");
    expect(document.activeElement).toBe(container.querySelector("#rule-book-topic-heading"));

    const before = window.location.hash;
    await enterQuery("999.9");
    expect(window.location.hash).toBe(before);
    expect(container.textContent).toContain("No rule 999.9.");
  });

  it("searches all words in any case in book order with marks, results count and empty wording", async () => {
    window.location.hash = "#rule-book";
    await render();
    await enterQuery("FOREST WALK");
    expect(container.textContent).toContain("2 results");
    const results = [...container.querySelectorAll(".rule-book-result")];
    expect(results).toHaveLength(2);
    expect(results[0]?.querySelector("a")?.textContent).toBe("100.2");
    expect(results[0]?.querySelector("a")?.getAttribute("href")).toBe("#rule-book/100.2");
    expect(results[1]?.querySelector("a")?.textContent).toBe("Forest walk");
    expect(results[1]?.querySelector("a")?.getAttribute("href")).toBe("#rule-book/glossary/Forest%20walk");
    expect([...results[0]!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["forest", "walk"]);
    expect([...results[1]!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "Forest",
      "walk",
      "forest",
      "walk",
    ]);

    await enterQuery("zzzz");
    expect(container.textContent).toContain('Nothing found for "zzzz".');
  });

  it("shows the first 100 matches and Show more", async () => {
    currentRead = ready(makeBook(105));
    window.location.hash = "#rule-book";
    await render();
    await enterQuery("needle");
    expect(container.textContent).toContain("105 results");
    expect(container.querySelectorAll(".rule-book-result")).toHaveLength(100);
    await act(async () => button("Show more")!.click());
    expect(container.querySelectorAll(".rule-book-result")).toHaveLength(105);
    expect(button("Show more")).toBeUndefined();
  });
});
