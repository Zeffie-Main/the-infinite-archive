import { useState } from "react";
import { loadCollectionDisplayPreferences } from "../collection/collection-display-preferences.js";
import { openCardDataSettings, openSettingsSection } from "../decks/validation-help.js";
import type { CatalogMaintenance } from "../shared/types.js";
import { CardDataBlock } from "./card-data-block.js";
import { CollectionBlock } from "./collection-block.js";
import { DecksBlock } from "./decks-block.js";
import { PriceChangesBlock } from "./price-changes-block.js";
import { RecentCardsBlock } from "./recent-cards-block.js";
import { SearchBlock } from "./search-block.js";
import { SetsBlock } from "./sets-block.js";
import { TradesBlock } from "./trades-block.js";
import { WishlistsBlock } from "./wishlists-block.js";
import "./home.css";

/** Home without card data: say truthfully what is being set up and what works while waiting. */
function GettingStartedBlock({ refresh }: { refresh: CatalogMaintenance["refresh"] | null }) {
  const ready = refresh?.state === "succeeded";
  const settingUp = refresh?.state === "running";
  const cardList = ready ? "Ready" : settingUp ? "Setting up…" : "Needs a download";
  const cardsMissing =
    refresh?.deckData?.state === "done" &&
    refresh.deckData.sources.some((row) => row.source === "cards" && row.status === "missing");
  const deckBuilderReady = ready && refresh?.deckData?.state !== "failed" && !cardsMissing;
  const deckBuilder = deckBuilderReady
    ? "Ready"
    : ready
      ? "Downloaded later, when you're online"
      : "Comes with the card list";
  return (
    <section className="home-block home-getting-started" aria-labelledby="home-getting-started-title">
      <div className="home-block-head">
        <h2 id="home-getting-started-title">Getting started</h2>
      </div>
      <dl className="home-data-list">
        <div className="home-data-row">
          <dt>Card list</dt>
          <dd>{cardList}</dd>
        </div>
        <div className="home-data-row">
          <dt>Deck builder</dt>
          <dd>{deckBuilder}</dd>
        </div>
        <div className="home-data-row">
          <dt>Card roles and booster lists</dt>
          <dd>Downloaded later, when you're online</dd>
        </div>
      </dl>
      <div className="home-while-wait">
        <h3>While you wait</h3>
        <div className="home-getting-started-actions">
          <button type="button" className="secondary-button" onClick={() => openSettingsSection("display")}>
            Choose a theme
          </button>
          <button type="button" className="secondary-button" onClick={openCardDataSettings}>
            Card updates
          </button>
        </div>
      </div>
    </section>
  );
}

/** Home: your decks, recently viewed cards, sets, price changes, collection, wishlists and card data. */
export function HomeScreen({
  catalogAvailable = true,
  refresh = null,
  writeToken = "",
}: {
  writeToken?: string;
  catalogAvailable?: boolean;
  refresh?: CatalogMaintenance["refresh"] | null;
} = {}) {
  const [display] = useState(loadCollectionDisplayPreferences);
  const hideValues = display.hideOverviewValues;
  return (
    <section className="home-screen" aria-labelledby="home-title">
      <h1 id="home-title" className="visually-hidden">
        Home
      </h1>
      {catalogAvailable && (
        <>
          <SearchBlock />
          <div className="home-layout">
            <div className="home-main">
              <DecksBlock />
              <RecentCardsBlock writeToken={writeToken} />
              <div className="home-main-bottom">
                <SetsBlock />
                {!hideValues && <PriceChangesBlock />}
              </div>
            </div>
            <aside className="home-side" aria-label="Your collection and data">
              <CollectionBlock hideValues={hideValues} />
              <WishlistsBlock hideValues={hideValues} />
              <TradesBlock />
              <CardDataBlock />
            </aside>
          </div>
        </>
      )}
      {!catalogAvailable && <GettingStartedBlock refresh={refresh} />}
    </section>
  );
}
