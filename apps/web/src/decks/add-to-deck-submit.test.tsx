// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AddToDeckAction } from "./add-to-deck.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

it("retries a failed read and refuses to replay an unconfirmed legacy create", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new TypeError("Offline"))
    .mockResolvedValueOnce(Response.json({ decks: [] }))
    .mockRejectedValueOnce(new TypeError("Response lost"))
    .mockRejectedValueOnce(new TypeError("Still offline"))
    .mockResolvedValueOnce(Response.json({ decks: [] }))
    .mockResolvedValueOnce(Response.json({ decks: [] }))
    .mockRejectedValueOnce(new TypeError("Retry response lost"));
  vi.stubGlobal("fetch", fetch);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (text: string) => {
    const match = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.includes(text));
    if (!match) throw new Error(`Missing button ${text}`);
    return match;
  };
  try {
    await act(async () => {
      root.render(
        <AddToDeckAction
          card={{ cardName: "Legacy test card", oracleId: "11111111-1111-4111-8111-111111111111" }}
          writeToken="test-token"
        />,
      );
    });
    await act(async () => button("Add to deck").click());
    await act(async () => button("Add to new deck…").click());
    const title = document.querySelector("input");
    if (!title) throw new Error("Missing deck title input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(title, "Legacy deck");
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Create and add").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "The app's local service is not running. Restart The Infinite Archive, then try again.",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      const submit = button("Create and add");
      submit.click();
      submit.click();
    });
    const posts = () => fetch.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String(posts()[0]?.[1]?.body))).toEqual({
      title: "Legacy deck",
      initialEntry: expect.objectContaining({ board: "mainboard", quantity: 1 }),
    });
    await act(async () => button("Check saved result").click());
    expect(posts()).toHaveLength(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "The app's local service is not running. Restart The Infinite Archive, then try again.",
    );
    await act(async () => button("Check saved result").click());
    expect(posts()).toHaveLength(1);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be confirmed");
    await act(async () => button("Retry add").click());
    expect(posts()).toHaveLength(2);
    expect(posts()[1]?.[1]?.body).toBe(posts()[0]?.[1]?.body);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
