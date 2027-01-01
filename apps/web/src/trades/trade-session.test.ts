// @vitest-environment happy-dom
import type { Trade, TradeRow } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.js";
import { TradeSession, tradeChangedElsewhere, tradeDeletedMessage, tradeUrl } from "./trade-session.js";

const api = vi.hoisted(() => ({ readApiJson: vi.fn(), writeApiJson: vi.fn() }));
vi.mock("../api/client.js", async (original) => ({ ...(await original<object>()), ...api }));

const tradeId = "70000000-0000-4000-8000-000000000001";
const printingId = "20000000-0000-4000-8000-000000000001";

const row = (extra: Partial<TradeRow> = {}): TradeRow => ({
  printingId,
  finish: "nonfoil",
  quantity: 1,
  customPriceCents: null,
  cardName: "Sol Ring",
  setCode: "tst",
  collectorNumber: "1",
  ...extra,
});

const baseTrade = (): Trade => ({
  id: tradeId,
  name: "Trade 1",
  createdAt: "2026-12-29T10:00:00.000Z",
  updatedAt: "2026-12-29T10:00:00.000Z",
  revision: 1,
  give: { rows: [], cashCents: null },
  get: { rows: [], cashCents: null },
});

let server: Trade;
let damaged: boolean;
let deleted: boolean;
let refuse: string | null;

function serverPut(body: Record<string, unknown>, trade: Trade): Trade {
  if (body.expectedRevision !== trade.revision) throw new ApiError("This trade changed in another window.", 409);
  return {
    ...trade,
    name: body.name as string,
    give: body.give as Trade["give"],
    get: body.get as Trade["get"],
    revision: trade.revision + 1,
    updatedAt: "2026-12-29T10:01:00.000Z",
  };
}

function session() {
  return new TradeSession(tradeId, { writeToken: () => "token", onSaved: () => undefined });
}

beforeEach(() => {
  server = baseTrade();
  damaged = false;
  deleted = false;
  refuse = null;
  api.readApiJson.mockReset();
  api.writeApiJson.mockReset();
  api.readApiJson.mockImplementation(async (path: string) => {
    expect(path).toBe(tradeUrl(tradeId));
    if (deleted) throw new ApiError("Trade not found.", 404);
    if (damaged) throw new ApiError("This saved trade is damaged and could not be opened.", 409);
    return structuredClone(server);
  });
  api.writeApiJson.mockImplementation(
    async (path: string, options: { method: string; body: Record<string, unknown> }) => {
      expect(path).toBe(tradeUrl(tradeId));
      if (deleted) throw new ApiError("Trade not found.", 404);
      if (refuse) throw new ApiError(refuse, 400);
      if (options.method === "PUT") {
        server = serverPut(options.body, server);
        return structuredClone(server);
      }
      if (options.method === "DELETE") {
        deleted = true;
        return undefined;
      }
      throw new Error(`unexpected ${options.method}`);
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TradeSession saving", () => {
  it("combines quick edits into one PUT after about 400 ms", async () => {
    vi.useFakeTimers();
    const trade = session();
    await trade.load();
    trade.addCard("give", row());
    trade.changeQuantity("give", `${printingId}:nonfoil`, 2);
    trade.setCash("give", 500);
    expect(api.writeApiJson).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(399);
    expect(api.writeApiJson).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.writeApiJson).toHaveBeenCalledOnce();
    expect(api.writeApiJson.mock.calls[0]![1]).toMatchObject({
      method: "PUT",
      body: {
        expectedRevision: 1,
        name: "Trade 1",
        give: { rows: [row({ quantity: 3 })], cashCents: 500 },
        get: { rows: [], cashCents: null },
      },
    });
    expect(trade.state.trade?.revision).toBe(2);
    expect(trade.unsaved).toBe(false);
  });

  it("combines edits made while a save is in flight into one second PUT", async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const baseWrite = api.writeApiJson.getMockImplementation()!;
    api.writeApiJson.mockImplementationOnce(
      async (path: string, options: { method: string; body: Record<string, unknown> }) => {
        await gate.promise;
        return baseWrite(path, options);
      },
    );
    const trade = session();
    await trade.load();
    trade.setCash("give", 500);
    await vi.advanceTimersByTimeAsync(400);
    expect(api.writeApiJson).toHaveBeenCalledOnce();
    trade.addCard("get", row());
    trade.setCash("give", 700);
    await vi.advanceTimersByTimeAsync(400);
    expect(api.writeApiJson).toHaveBeenCalledOnce();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(api.writeApiJson).toHaveBeenCalledTimes(2);
    expect(api.writeApiJson.mock.calls[1]![1]).toMatchObject({
      method: "PUT",
      body: {
        expectedRevision: 2,
        give: { rows: [], cashCents: 700 },
        get: { rows: [row()], cashCents: null },
      },
    });
    expect(trade.state.trade?.revision).toBe(3);
    expect(trade.unsaved).toBe(false);
  });

  it("keeps failed edits, shows the reason and saves them on retry", async () => {
    const trade = session();
    await trade.load();
    refuse = "The disk is full.";
    trade.addCard("give", row({ quantity: 2 }));
    const saved = await trade.flush();
    expect(saved).toBe(false);
    expect(trade.state).toMatchObject({ saveState: "failed", saveError: "The disk is full." });
    expect(trade.state.trade?.give.rows[0]).toMatchObject({ quantity: 2 });
    expect(trade.unsaved).toBe(true);
    // Leaving and coming back must not overwrite the kept edits with an older read.
    const reads = api.readApiJson.mock.calls.length;
    await trade.load();
    expect(api.readApiJson).toHaveBeenCalledTimes(reads);
    expect(trade.state.trade?.give.rows).toHaveLength(1);
    refuse = null;
    expect(await trade.retry()).toBe(true);
    expect(server.give.rows[0]).toMatchObject({ quantity: 2 });
    expect(trade.state).toMatchObject({ saveState: "idle", saveError: "" });
    expect(trade.unsaved).toBe(false);
  });

  it("shows the latest trade after a 409 conflict and discards the stale change", async () => {
    const trade = session();
    await trade.load();
    server = {
      ...baseTrade(),
      name: "Theirs",
      revision: 5,
      give: { rows: [row()], cashCents: 200 },
    };
    trade.addCard("give", row({ quantity: 1 }));
    trade.setCash("give", 700);
    await trade.flush();
    expect(trade.state.notice).toBe(tradeChangedElsewhere);
    expect(trade.state.trade).toMatchObject({ name: "Theirs", revision: 5 });
    expect(trade.state.trade?.give).toEqual({ rows: [row()], cashCents: 200 });
    expect(trade.state.saveState).toBe("idle");
    expect(trade.unsaved).toBe(false);
  });

  it("treats an edit made during a read as a conflict when another window changed the trade", async () => {
    const trade = session();
    await trade.load();
    server = { ...baseTrade(), name: "Theirs", revision: 5 };
    const reading = trade.load();
    trade.setCash("give", 700);
    await reading;
    await trade.flush();
    expect(server.name).toBe("Theirs");
    expect(trade.state.notice).toBe(tradeChangedElsewhere);
    expect(trade.state.trade).toMatchObject({ name: "Theirs", revision: 5 });
  });

  it("reads the newest trade again on retry when the read after a conflict failed", async () => {
    const trade = session();
    await trade.load();
    server = { ...baseTrade(), name: "Theirs", revision: 5 };
    api.readApiJson.mockRejectedValueOnce(new Error("The local service stopped."));
    trade.setCash("give", 700);
    await trade.flush();
    expect(trade.state).toMatchObject({ saveState: "failed", saveError: "The local service stopped." });
    expect(await trade.retry()).toBe(true);
    expect(trade.state).toMatchObject({ saveState: "idle", notice: tradeChangedElsewhere });
    expect(trade.state.trade).toMatchObject({ name: "Theirs", revision: 5 });
  });

  it("reports a deleted trade on a 404 save and on a 404 read", async () => {
    const trade = session();
    await trade.load();
    deleted = true;
    trade.setCash("give", 500);
    await trade.flush();
    expect(trade.state).toMatchObject({
      trade: null,
      unavailable: "deleted",
      readError: tradeDeletedMessage,
      notice: "",
    });
    const fresh = session();
    await fresh.load();
    expect(fresh.state).toMatchObject({ unavailable: "deleted", readError: tradeDeletedMessage, notice: "" });
  });

  it("shows a damaged trade's own message, never the changed-in-another-window text", async () => {
    damaged = true;
    const trade = session();
    await trade.load();
    expect(trade.state).toMatchObject({
      trade: null,
      unavailable: "damaged",
      readError: "This saved trade is damaged and could not be opened.",
      notice: "",
    });
    expect(trade.state.notice).not.toContain("changed in another window");
  });

  it("renames with the whole trade and deletes with a DELETE body", async () => {
    const trade = session();
    expect(await trade.rename("  Commander night  ")).toBe("");
    expect(api.writeApiJson.mock.calls[0]![1]).toMatchObject({
      method: "PUT",
      body: {
        expectedRevision: 1,
        name: "Commander night",
        give: { rows: [], cashCents: null },
        get: { rows: [], cashCents: null },
      },
    });
    expect(server.name).toBe("Commander night");
    expect(await trade.deleteTrade()).toBe("");
    expect(api.writeApiJson.mock.calls[1]![1]).toMatchObject({ method: "DELETE", body: {} });
    expect(trade.state.trade).toBeNull();
  });
});
