import type { Finish } from "@mtg-tool/shared";

export function FinishOverlay({ finish }: { finish: Finish | null | undefined }) {
  if (finish === "foil") return <span className="foil-sheen-overlay" aria-hidden="true" />;
  if (finish === "etched") return <span className="etched-overlay" aria-hidden="true" />;
  return null;
}
