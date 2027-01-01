import { randomUUID } from "node:crypto";
import { type Trade, tradeSchema, type TradeSide, tradeSidesSchema, type TradeSummary } from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";

export class TradeStoreError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TradeStoreError";
  }
}

export type TradeChange =
  | { type: "create" }
  | { type: "update"; id: string; expectedRevision: number; name: string; give: TradeSide; get: TradeSide }
  | { type: "delete"; id: string };

type StoredTrade = Omit<Trade, "give" | "get"> & { sidesJson: string };
const selectTrade =
  "SELECT id, name, revision, created_at AS createdAt, updated_at AS updatedAt, sides_json AS sidesJson FROM trades";

function readSides(json: string) {
  try {
    const result = tradeSidesSchema.safeParse(JSON.parse(json));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function decodeTrade(identity: Omit<Trade, "give" | "get">, sidesJson: string): Trade | undefined {
  const sides = readSides(sidesJson);
  if (!sides) return undefined;
  const result = tradeSchema.safeParse({ ...identity, ...sides });
  return result.success ? result.data : undefined;
}

export function listTrades({ sqlite }: DatabaseConnection): TradeSummary[] {
  const count = (side: TradeSide | undefined) => side?.rows.reduce((sum, row) => sum + row.quantity, 0) ?? 0;
  return sqlite
    .prepare<[], StoredTrade>(`${selectTrade} ORDER BY updated_at DESC, id`)
    .all()
    .map(({ sidesJson, ...identity }) => {
      const trade = decodeTrade(identity, sidesJson);
      return { ...identity, giveCount: count(trade?.give), getCount: count(trade?.get) };
    });
}

function tradeNotFound(): never {
  throw new TradeStoreError("Trade not found.", 404);
}

export function readTrade({ sqlite }: DatabaseConnection, id: string): Trade {
  const row = sqlite.prepare<[string], StoredTrade>(`${selectTrade} WHERE id=?`).get(id);
  if (!row) return tradeNotFound();
  const { sidesJson, ...identity } = row;
  const trade = decodeTrade(identity, sidesJson);
  if (!trade) throw new TradeStoreError("This saved trade is damaged and could not be opened.", 409);
  return trade;
}

export function writeTrade(connection: DatabaseConnection, change: TradeChange, now: string): Trade | undefined {
  const { sqlite } = connection;
  return sqlite
    .transaction(() => {
      if (change.type === "create") {
        const names = new Set(sqlite.prepare<[], string>("SELECT name FROM trades").pluck().all());
        let number = 1;
        while (names.has(`Trade ${number}`)) number++;
        const side = { rows: [], cashCents: null };
        const trade: Trade = {
          id: randomUUID(),
          name: `Trade ${number}`,
          revision: 0,
          createdAt: now,
          updatedAt: now,
          give: side,
          get: side,
        };
        sqlite
          .prepare("INSERT INTO trades (id,name,revision,created_at,updated_at,sides_json) VALUES (?,?,0,?,?,?)")
          .run(trade.id, trade.name, now, now, JSON.stringify({ give: side, get: side }));
        return trade;
      }
      const { id } = change;
      if (change.type === "delete") {
        if (!sqlite.prepare("DELETE FROM trades WHERE id=?").run(id).changes) tradeNotFound();
        return undefined;
      }
      const { name, give, get, expectedRevision } = change;
      const updated = sqlite
        .prepare("UPDATE trades SET name=?, revision=revision+1, updated_at=?, sides_json=? WHERE id=? AND revision=?")
        .run(name, now, JSON.stringify({ give, get }), id, expectedRevision);
      if (!updated.changes) {
        if (!sqlite.prepare("SELECT 1 FROM trades WHERE id=?").get(id)) tradeNotFound();
        throw new TradeStoreError("This trade changed in another window. Open it again before saving.", 409);
      }
      return readTrade(connection, id);
    })
    .immediate();
}
