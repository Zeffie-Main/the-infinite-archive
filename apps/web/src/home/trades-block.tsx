import { tradeListResponseSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { tradeHash, tradesHash } from "../navigation.js";
import { formatShortDate } from "../shared/formatting.js";
import { useHomeRead } from "./use-home-read.js";

async function readTrades(signal: AbortSignal) {
  const body = parseWire(tradeListResponseSchema, await readApiJson<unknown>("/api/trades", { signal }));
  return body.trades;
}

/** Up to five newest saved trades, or the way to make the first one. */
export function TradesBlock() {
  const trades = useHomeRead("home-trades", readTrades);
  if (!trades) return null;
  const shown = trades.slice(0, 5);
  return (
    <section className="home-block home-trades" aria-labelledby="home-trades-title">
      <div className="home-block-head">
        <h2 id="home-trades-title">Trades</h2>
        <a className="home-link" href={tradesHash()}>
          {shown.length ? "All trades" : "New trade"}
        </a>
      </div>
      {shown.length > 0 && (
        <ul className="home-row-list">
          {shown.map((trade) => (
            <li key={trade.id}>
              <a className="home-wishlist-row home-trade-row" href={tradeHash(trade.id)}>
                <span className="home-wishlist-name">{trade.name}</span>
                <span className="home-wishlist-count">{formatShortDate(trade.updatedAt)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
