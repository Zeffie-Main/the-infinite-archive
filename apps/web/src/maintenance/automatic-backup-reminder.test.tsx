// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AutomaticBackupReminder, useAutomaticBackupReminder } from "./automatic-backup-reminder.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});
async function mount() {
  const host = document.createElement("div");
  const root = createRoot(host);
  function Harness() {
    const reminder = useAutomaticBackupReminder();
    return (
      <>
        <button type="button" onClick={reminder.afterSave}>
          Save confirmed
        </button>
        <AutomaticBackupReminder reminder={reminder} onOpenSettings={() => {}} />
      </>
    );
  }
  await act(async () => root.render(<Harness />));
  return {
    host,
    save: async () => act(async () => host.querySelector("button")!.click()),
    close: async () => act(async () => root.unmount()),
  };
}
it("does no startup read, deduplicates pending saves and persists opt-out", async () => {
  let finish!: (value: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const h = await mount();
  expect(fetch).not.toHaveBeenCalled();
  await h.save();
  await h.save();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(h.host.querySelector("aside")).toBeNull();
  await act(async () => finish(Response.json({ supported: true, enabled: false, state: "idle" })));
  expect(h.host.querySelector("aside")).not.toBeNull();
  await act(async () => h.host.querySelector("input")!.click());
  expect(h.host.textContent).toContain("You could lose your collection and decks if something goes wrong.");
  await h.close();
  sessionStorage.clear();
  const next = await mount();
  await next.save();
  expect(fetch).toHaveBeenCalledTimes(1);
  await next.close();
});
it.each([
  { supported: false, enabled: false, state: "idle" },
  { supported: true, enabled: true, state: "idle" },
  { supported: true, enabled: false, state: "idle", reason: "Unavailable" },
  null,
])("suppresses unavailable, enabled or failed status: %j", async (status) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (!status) throw new Error("offline");
      return Response.json(status);
    }),
  );
  const h = await mount();
  await h.save();
  expect(h.host.querySelector("aside")).toBeNull();
  await h.close();
});
it("dismisses for the session across remount and fails closed on blocked storage", async () => {
  const fetch = vi.fn(async () => Response.json({ supported: true, enabled: false, state: "idle" }));
  vi.stubGlobal("fetch", fetch);
  const h = await mount();
  await h.save();
  await act(async () =>
    Array.from(h.host.querySelectorAll("button"))
      .find((b) => b.textContent === "Dismiss")!
      .click(),
  );
  await h.save();
  await h.close();
  const next = await mount();
  await next.save();
  await next.close();
  expect(fetch).toHaveBeenCalledTimes(1);
  sessionStorage.clear();
  vi.stubGlobal("localStorage", {
    getItem() {
      throw new Error("blocked");
    },
  });
  const blocked = await mount();
  await blocked.save();
  await blocked.close();
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});
