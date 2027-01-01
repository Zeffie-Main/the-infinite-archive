// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardRulings, FlavorText } from "./rulings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const updatedAt = "2026-12-29T17:00:34.236-05:00";
const ruling = (publishedAt: string, source: "wotc" | "scryfall", comment: string) => ({
  publishedAt,
  source,
  comment,
});

type Request = { path: string; reply: (body: unknown, status?: number) => Promise<void> };
let requests: Request[];
let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (path: string) =>
        new Promise<Response>((resolve) => {
          requests.push({
            path,
            reply: async (body, status = 200) => {
              resolve(Response.json(body, { status }));
              await flush();
            },
          });
        }),
    ),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderCard(oracleId: string) {
  await act(async () => root.render(<CardRulings oracleId={oracleId} />));
}
const text = () => container.textContent ?? "";
const details = () => container.querySelector("details");

describe("card rulings", () => {
  it("reads when the card opens and reserves one line while loading", async () => {
    await renderCard(oracle(1));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toBe(`/api/cards/${oracle(1)}/rulings`);
    expect(text()).toBe("");
    expect(container.querySelector(".card-rulings--loading")).not.toBeNull();
    expect(details()).toBeNull();
  });

  it("shows a closed section with the count, dates, note label and Scryfall date", async () => {
    await renderCard(oracle(1));
    await requests[0]!.reply({
      state: "ready",
      updatedAt,
      rulings: [ruling("2025-02-07", "wotc", "Tap for {U}."), ruling("2024-01-02", "scryfall", "Older note.")],
    });
    const section = details()!;
    expect(section).not.toBeNull();
    expect(section.hasAttribute("open")).toBe(false);
    expect(section.querySelector("summary")!.textContent).toBe("Rulings 2");
    expect(text()).toContain("Feb 7, 2025");
    expect(text()).toContain("Jan 2, 2024");
    expect(text()).toContain("Scryfall note");
    expect(text().match(/Scryfall note/g)).toHaveLength(1);
    expect(text()).toContain("Rulings from Scryfall, as of Dec 29, 2026.");
    expect(section.querySelector(".card-rulings-text .mana-symbol--inline")).not.toBeNull();
  });

  it("shows the plain line when the card has no rulings and no arrow", async () => {
    await renderCard(oracle(1));
    await requests[0]!.reply({ state: "ready", updatedAt, rulings: [] });
    expect(text()).toBe("No rulings for this card.");
    expect(details()).toBeNull();
    expect(container.querySelector("summary")).toBeNull();
  });

  it("shows the not-downloaded line", async () => {
    await renderCard(oracle(1));
    await requests[0]!.reply({ state: "not-downloaded" });
    expect(text()).toBe("Rulings not downloaded. They come with the next card update.");
    expect(details()).toBeNull();
  });

  it("shows the read-failed line on an error or malformed answer", async () => {
    await renderCard(oracle(1));
    await requests[0]!.reply({ error: "fixture failure" }, 500);
    expect(text()).toBe("Rulings could not be read.");
    await renderCard(oracle(2));
    await requests[1]!.reply({ state: "unexpected" });
    expect(text()).toBe("Rulings could not be read.");
  });

  it("ignores a late answer for an earlier card", async () => {
    await renderCard(oracle(1));
    await renderCard(oracle(2));
    expect(requests).toHaveLength(2);
    await requests[0]!.reply({
      state: "ready",
      updatedAt,
      rulings: [ruling("2025-02-07", "wotc", "Old card ruling.")],
    });
    expect(text()).toBe("");
    expect(details()).toBeNull();
    await requests[1]!.reply({
      state: "ready",
      updatedAt,
      rulings: [ruling("2025-01-01", "wotc", "New card ruling.")],
    });
    expect(text()).toContain("New card ruling.");
    expect(text()).not.toContain("Old card ruling.");
  });

  it("closes again for the next card", async () => {
    await renderCard(oracle(1));
    await requests[0]!.reply({ state: "ready", updatedAt, rulings: [ruling("2025-02-07", "wotc", "First.")] });
    const first = details()!;
    await act(async () => first.setAttribute("open", ""));
    expect(details()!.hasAttribute("open")).toBe(true);
    await renderCard(oracle(2));
    await requests[1]!.reply({ state: "ready", updatedAt, rulings: [ruling("2025-01-01", "wotc", "Second.")] });
    expect(details()!.hasAttribute("open")).toBe(false);
    expect(text()).toContain("Second.");
  });

  it("shows the same plain date in America/New_York", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      await renderCard(oracle(1));
      await requests[0]!.reply({
        state: "ready",
        updatedAt,
        rulings: [ruling("2025-02-07", "wotc", "Energy counters.")],
      });
      expect(text()).toContain("Feb 7, 2025");
      expect(text()).not.toContain("Feb 6, 2025");
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});

describe("FlavorText", () => {
  it("shows stressed words without their asterisks and keeps a lone asterisk", async () => {
    await act(async () => root.render(<FlavorText text={"I don't *need* it, I *want* it. 5 * 2"} />));
    expect(container.textContent).toBe("I don't need it, I want it. 5 * 2");
    expect([...container.querySelectorAll("em")].map((word) => word.textContent)).toEqual(["need", "want"]);
  });
});
