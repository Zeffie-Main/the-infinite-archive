import { wishlistListResponseSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { wishlistHash } from "../navigation.js";
import { wishlistCards, wishlistValue } from "../wishlist/wishlist-model.js";
import { useHomeRead } from "./use-home-read.js";

async function readWishlists(signal: AbortSignal) {
  const body = parseWire(wishlistListResponseSchema, await readApiJson<unknown>("/api/wishlists", { signal }));
  return body.wishlists;
}

/** Up to five wishlists with their card counts and totals. */
export function WishlistsBlock({ hideValues }: { hideValues: boolean }) {
  const wishlists = useHomeRead("home-wishlists", readWishlists);
  const shown = wishlists?.filter((list) => list.copies > 0).slice(0, 5) ?? [];
  if (shown.length === 0) return null;
  return (
    <section className="home-block home-wishlists" aria-labelledby="home-wishlists-title">
      <div className="home-block-head">
        <h2 id="home-wishlists-title">Wishlists</h2>
      </div>
      <ul className="home-row-list">
        {shown.map((list) => (
          <li key={list.wishlistId}>
            <a className="home-wishlist-row" href={wishlistHash(list.wishlistId)}>
              <span className="home-wishlist-name">{list.name}</span>
              <span className="home-wishlist-count">{wishlistCards(list)}</span>
              {!hideValues && <span className="home-wishlist-total">{wishlistValue(list)}</span>}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
