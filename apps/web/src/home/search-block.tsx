import { cardRandomResponseSchema } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { openCardsSearch } from "../cards/cards-search-state.js";
import { cardHash } from "../navigation.js";

/** The Home search field and its Random card button. */
export function SearchBlock() {
  const [query, setQuery] = useState("");
  const randomRequest = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      randomRequest.current?.abort();
      randomRequest.current = null;
    },
    [],
  );

  const openRandomCard = () => {
    if (randomRequest.current) return;
    const controller = new AbortController();
    randomRequest.current = controller;
    readApiJson<unknown>("/api/cards/random", { signal: controller.signal })
      .then((body) => parseWire(cardRandomResponseSchema, body))
      .then((body) => {
        if (!controller.signal.aborted) window.location.hash = cardHash(body.match.oracleId, body.match.printingId);
      })
      .catch(() => {
        /* A failed random read leaves the screen as it is. */
      })
      .finally(() => {
        if (randomRequest.current === controller) randomRequest.current = null;
      });
  };

  return (
    <form
      className="home-search"
      role="search"
      aria-label="Search cards"
      onSubmit={(event) => {
        event.preventDefault();
        openCardsSearch(query);
      }}
    >
      <input
        type="search"
        aria-label="Search cards"
        placeholder="Search cards"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      <button type="button" className="secondary-button home-random-button" onClick={openRandomCard}>
        Random card
      </button>
    </form>
  );
}
