import { type CardVersionFacts, cardVersionLabels } from "@mtg-tool/shared";

/** The grey labels that set an Arena, MTGO or rebalanced version apart. Paper and unknown versions show none. */
export function CardVersionTags({ facts }: { facts: Partial<CardVersionFacts> }) {
  return cardVersionLabels(facts).map((label) => (
    <span className="tag card-version-tag" key={label}>
      {label}
    </span>
  ));
}
