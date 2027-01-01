import { type Trade, type TradeRow, tradeSchema } from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import {
  addTradeRow,
  clearTradeSide,
  removeTradeRow,
  replaceTradeRow,
  restoreTradeRow,
  setTradeRowCustomPrice,
  setTradeRowQuantity,
  setTradeSideCash,
  type TradeSideKey,
  tradeRowKey,
} from "./trade-model.js";

export const tradeUrl = (tradeId: string) => `/api/trades/${encodeURIComponent(tradeId)}`;

export const tradeChangedElsewhere = "This trade was changed in another window. The latest version is shown.";
export const tradeDeletedMessage = "This trade was deleted.";

type TradeUnavailable = "deleted" | "damaged" | "error";
type TradeSaveState = "idle" | "saving" | "failed";

export type TradeSessionState = {
  trade: Trade | null;
  readError: string;
  unavailable: TradeUnavailable | null;
  notice: string;
  saveState: TradeSaveState;
  saveError: string;
};

const saveDelayMs = 400;

/**
 * One saved trade's edits. The screen applies every change at once, then saves the newest whole trade at most once
 * after a short pause, one save at a time. It outlives the open page so a failed save keeps its edits on return.
 */
export class TradeSession {
  state: TradeSessionState = {
    trade: null,
    readError: "",
    unavailable: null,
    notice: "",
    saveState: "idle",
    saveError: "",
  };
  private readonly listeners = new Set<() => void>();
  private baseRevision = 0;
  private editVersion = 0;
  private ackedVersion = 0;
  private saves = 0;
  private reads = 0;
  private shownRead = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private debounceWaiters: Array<() => void> = [];
  private running: Promise<void> | null = null;
  private force = false;

  constructor(
    readonly tradeId: string,
    private readonly shell: { writeToken: () => string; onSaved: () => void },
  ) {}

  get writeToken() {
    return this.shell.writeToken();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<TradeSessionState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private get dirty() {
    return this.editVersion > this.ackedVersion;
  }
  get unsaved() {
    return this.dirty || this.running !== null || this.timer !== undefined;
  }

  private clearTimer() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const resolve of this.debounceWaiters.splice(0)) resolve();
  }
  private schedule() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      for (const resolve of this.debounceWaiters.splice(0)) resolve();
      if (this.dirty && !this.running) void this.startSaving();
    }, saveDelayMs);
  }
  private waitDebounce() {
    if (this.timer === undefined) return Promise.resolve();
    return new Promise<void>((resolve) => this.debounceWaiters.push(resolve));
  }
  private change(mutator: (trade: Trade) => Trade) {
    const current = this.state.trade;
    if (!current || this.state.unavailable) return;
    const next = mutator(current);
    if (next === current) return;
    this.editVersion += 1;
    this.set({ trade: next, notice: "" });
    this.schedule();
  }

  /** A read is not shown if it was overtaken by a save or if a newer read already showed its answer. */
  private async read(): Promise<Trade> {
    const { saves } = this;
    const editAtStart = this.editVersion;
    const turn = ++this.reads;
    const current = () => saves === this.saves && turn > this.shownRead;
    try {
      const trade = parseWire(tradeSchema, await readApiJson(tradeUrl(this.tradeId)));
      if (current()) {
        this.shownRead = turn;
        // An edit made during the read keeps its old revision, so a change from another window is a conflict.
        if (this.editVersion === editAtStart) {
          this.baseRevision = trade.revision;
          this.set({ trade, readError: "", unavailable: null, notice: "", saveState: "idle", saveError: "" });
        } else {
          this.set({ readError: "", unavailable: null });
        }
      }
      return trade;
    } catch (error) {
      if (current()) {
        if (error instanceof ApiError && error.status === 404) {
          this.set({
            trade: null,
            readError: tradeDeletedMessage,
            unavailable: "deleted",
            notice: "",
            saveState: "idle",
            saveError: "",
          });
        } else if (error instanceof ApiError && error.status === 409) {
          this.set({
            trade: null,
            readError: error.message || "This saved trade is damaged and could not be opened.",
            unavailable: "damaged",
            notice: "",
            saveState: "idle",
            saveError: "",
          });
        } else {
          this.set(
            this.state.trade
              ? { readError: (error as Error).message || "The trade could not be read." }
              : {
                  readError: (error as Error).message || "The trade could not be read.",
                  unavailable: "error",
                },
          );
        }
      }
      throw error;
    }
  }
  load = () =>
    this.unsaved || this.state.unavailable === "deleted"
      ? Promise.resolve()
      : this.read().then(
          () => undefined,
          () => undefined,
        );

  private async reloadAfterConflict() {
    this.ackedVersion = this.editVersion;
    const turn = ++this.reads;
    try {
      const latest = parseWire(tradeSchema, await readApiJson(tradeUrl(this.tradeId)));
      this.shownRead = turn;
      this.baseRevision = latest.revision;
      this.set({
        trade: latest,
        readError: "",
        unavailable: null,
        notice: tradeChangedElsewhere,
        saveState: "idle",
        saveError: "",
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        this.set({
          trade: null,
          readError: tradeDeletedMessage,
          unavailable: "deleted",
          notice: "",
          saveState: "idle",
          saveError: "",
        });
      } else if (error instanceof ApiError && error.status === 409) {
        this.set({
          trade: null,
          readError: error.message || "This saved trade is damaged and could not be opened.",
          unavailable: "damaged",
          notice: "",
          saveState: "idle",
          saveError: "",
        });
      } else {
        this.set({
          notice: tradeChangedElsewhere,
          saveState: "failed",
          saveError: (error as Error).message || "The latest trade could not be loaded.",
        });
      }
    }
  }

  private async saveOnce() {
    const trade = this.state.trade;
    if (!trade) return;
    const version = this.editVersion;
    this.set({ saveState: "saving", saveError: "" });
    try {
      const saved = parseWire(
        tradeSchema,
        await writeApiJson<Trade>(tradeUrl(this.tradeId), {
          method: "PUT",
          writeToken: this.shell.writeToken(),
          body: {
            expectedRevision: this.baseRevision,
            name: trade.name,
            give: trade.give,
            get: trade.get,
          },
        }),
      );
      this.saves += 1;
      this.ackedVersion = version;
      this.baseRevision = saved.revision;
      if (this.editVersion === version) {
        this.set({ trade: saved, saveState: "idle", saveError: "", notice: "" });
      } else {
        this.set({ saveState: "idle", saveError: "" });
      }
      this.shell.onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await this.reloadAfterConflict();
        return;
      }
      if (error instanceof ApiError && error.status === 404) {
        this.set({
          trade: null,
          readError: tradeDeletedMessage,
          unavailable: "deleted",
          notice: "",
          saveState: "idle",
          saveError: "",
        });
        return;
      }
      this.set({ saveState: "failed", saveError: (error as Error).message || "The change could not be saved." });
    }
  }

  private startSaving(force = false): Promise<void> {
    if (force) this.force = true;
    if (this.running) return this.running;
    if (!this.dirty || !this.state.trade || this.state.unavailable) return Promise.resolve();
    const job = (async () => {
      try {
        while (this.dirty && this.state.trade && !this.state.unavailable) {
          if (!this.force) await this.waitDebounce();
          this.force = false;
          if (!this.dirty || !this.state.trade || this.state.unavailable) break;
          await this.saveOnce();
          if (this.state.saveState === "failed") break;
        }
      } finally {
        this.force = false;
        this.running = null;
      }
    })();
    this.running = job;
    return job;
  }

  /** Saves now and waits until nothing is unsaved or the save has failed. */
  async flush(): Promise<boolean> {
    this.force = true;
    this.clearTimer();
    await this.startSaving(true);
    this.force = false;
    return !this.unsaved;
  }

  /** A failed save is sent again; after a conflict nothing is left to send, so the newest trade is read again. */
  async retry(): Promise<boolean> {
    if (this.state.saveState === "failed" && !this.dirty) {
      await this.reloadAfterConflict();
      return this.state.saveState !== "failed";
    }
    return this.flush();
  }

  addCard(side: TradeSideKey, row: TradeRow) {
    this.change((trade) => {
      const currentSide = trade[side];
      const nextSide = addTradeRow(currentSide, row);
      return nextSide === currentSide ? trade : { ...trade, [side]: nextSide };
    });
  }
  removeRow(side: TradeSideKey, key: string): { row: TradeRow; index: number } | null {
    const trade = this.state.trade;
    if (!trade) return null;
    const index = trade[side].rows.findIndex((row) => tradeRowKey(row) === key);
    const row = trade[side].rows[index];
    if (!row) return null;
    this.change((current) => ({ ...current, [side]: removeTradeRow(current[side], key) }));
    return { row, index };
  }
  restoreRow(side: TradeSideKey, row: TradeRow, index: number) {
    this.change((trade) => {
      const currentSide = trade[side];
      const nextSide = restoreTradeRow(currentSide, row, index);
      return nextSide === currentSide ? trade : { ...trade, [side]: nextSide };
    });
  }
  changeQuantity(side: TradeSideKey, key: string, delta: number) {
    this.change((trade) => {
      const row = trade[side].rows.find((candidate) => tradeRowKey(candidate) === key);
      if (!row) return trade;
      const quantity = Math.max(1, Math.min(999, row.quantity + delta));
      return quantity === row.quantity ? trade : { ...trade, [side]: setTradeRowQuantity(trade[side], key, quantity) };
    });
  }
  setCustomPrice(side: TradeSideKey, key: string, customPriceCents: number | null) {
    this.change((trade) => ({ ...trade, [side]: setTradeRowCustomPrice(trade[side], key, customPriceCents) }));
  }
  setCash(side: TradeSideKey, cashCents: number | null) {
    this.change((trade) => ({ ...trade, [side]: setTradeSideCash(trade[side], cashCents) }));
  }
  clearAll() {
    this.change((trade) => ({ ...trade, give: clearTradeSide(), get: clearTradeSide() }));
  }
  renameLocal(name: string) {
    this.change((trade) => (trade.name === name ? trade : { ...trade, name }));
  }
  replacePrinting(side: TradeSideKey, key: string, replacement: TradeRow) {
    this.change((trade) => ({ ...trade, [side]: replaceTradeRow(trade[side], key, replacement) }));
  }

  async rename(name: string): Promise<string> {
    const normalized = name.trim().normalize("NFC");
    if (!this.state.trade) await this.load();
    if (!this.state.trade) return this.state.readError || "The trade could not be loaded.";
    if (this.state.trade.name !== normalized) this.renameLocal(normalized);
    const saved = await this.flush();
    if (this.state.saveError) return this.state.saveError;
    if (this.state.notice) return this.state.notice;
    return saved ? "" : "The change could not be saved.";
  }

  async deleteTrade(): Promise<string> {
    this.clearTimer();
    if (this.running) await this.running;
    try {
      await writeApiJson<unknown>(tradeUrl(this.tradeId), {
        method: "DELETE",
        writeToken: this.shell.writeToken(),
        body: {},
      });
      this.saves += 1;
      this.ackedVersion = this.editVersion;
      this.set({
        trade: null,
        readError: "",
        unavailable: null,
        notice: "",
        saveState: "idle",
        saveError: "",
      });
      this.shell.onSaved();
      return "";
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        this.saves += 1;
        this.ackedVersion = this.editVersion;
        this.set({
          trade: null,
          readError: "",
          unavailable: null,
          notice: "",
          saveState: "idle",
          saveError: "",
        });
        return "";
      }
      if (this.dirty) this.schedule();
      return (error as Error).message || "The trade could not be deleted.";
    }
  }
}
