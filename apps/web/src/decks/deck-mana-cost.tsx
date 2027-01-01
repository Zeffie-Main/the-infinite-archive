import { ManaCost } from "../mana-symbols.js";

export function DeckManaCost({ fact }: { fact: { state: string; value?: unknown } | undefined }) {
  if (!fact || fact.state !== "known" || typeof fact.value !== "string")
    return <span className="deck-cost-unknown" role="img" aria-label="Mana cost unavailable" />;
  return <ManaCost cost={fact.value} />;
}
