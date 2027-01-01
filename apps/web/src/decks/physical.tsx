import { useEffect, useRef, useState } from "react";
import { type DeckDocument, registeredDeckStateSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import type { ReviewArt } from "./build-review.js";
import type { CollectionSettings } from "./collection-mode.js";
import { CopyRegistration } from "./copy-registration.js";
import "./text-export.css";
import "./buildability.css";
import "./physical.css";

export type PhysicalFacet = "checking" | "copies" | "unsupported" | "error";
export interface PhysicalStatus {
  supported: boolean;
  registered: boolean;
  model: PhysicalFacet;
}
/** The collection-x marker is only meaningful on the copy-owned model. */
export function showsRegisteredMarker(status: PhysicalStatus) {
  return status.model === "copies" && status.registered;
}
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Copy data is unavailable. Retry.";
}
export function DeckPhysical({
  document,
  writeToken,
  onApplied,
  registrationRequest,
  collectionSettings,
  onCollectionSettings,
  onReviewOpen,
  entryArt,
  onStatus,
  editable = true,
}: {
  document: DeckDocument;
  writeToken: string;
  onApplied: (newDeckId?: string, built?: boolean) => void;
  registrationRequest?: number;
  /** The Collection box's match rules; the Build review reads and writes the same state. */
  collectionSettings: CollectionSettings;
  onCollectionSettings: (settings: CollectionSettings) => void;
  /** True while the Build review takes over the deck screen in place of the decklist. */
  onReviewOpen?: (open: boolean) => void;
  /** The artwork the decklist shows for each entry, reused for the review's card pictures. */
  entryArt?: ReadonlyMap<string, ReviewArt>;
  onStatus?: (status: PhysicalStatus) => void;
  /** A historical version is read-only and never offers registration or a physical write. */
  editable?: boolean;
}) {
  const [facet, setFacet] = useState<PhysicalFacet>("checking");
  const [probeError, setProbeError] = useState("");
  const [probeAttempt, setProbeAttempt] = useState(0);
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;
  const publishRef = useRef((next: PhysicalStatus) => statusRef.current?.(next));
  useEffect(() => {
    if (!editable) {
      setFacet("checking");
      publishRef.current({ supported: false, registered: false, model: "checking" });
      return;
    }
    const controller = new AbortController();
    let active = true;
    setFacet("checking");
    setProbeError("");
    publishRef.current({ supported: false, registered: false, model: "checking" });
    void readApiJson(`/api/decks/${encodeURIComponent(document.deckId)}/registered`, {
      signal: controller.signal,
    })
      .then((raw) => {
        if (!active) return;
        const wire = parseWire(registeredDeckStateSchema, raw);
        if (wire.state === "available") {
          setFacet("copies");
          publishRef.current({ supported: true, registered: !!wire.registration, model: "copies" });
        } else {
          setFacet("unsupported");
          publishRef.current({ supported: false, registered: false, model: "unsupported" });
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        publishRef.current({ supported: false, registered: false, model: "error" });
        setFacet("error");
        setProbeError(errorMessage(error));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [document.deckId, document.version.versionId, editable, probeAttempt]);
  if (!editable) return null;
  if (facet === "error") {
    return (
      <div className="deck-buildability-control">
        <p className="sheet-error" role="alert">
          {probeError}{" "}
          <button
            type="button"
            className="sheet-text-button"
            onClick={() => {
              setProbeAttempt((value) => value + 1);
            }}
          >
            Retry
          </button>
        </p>
      </div>
    );
  }
  if (facet === "copies") {
    return (
      <CopyRegistration
        key={`${document.deckId}:${document.version.versionId}`}
        document={document}
        writeToken={writeToken}
        registrationRequest={registrationRequest}
        entryArt={entryArt}
        settings={collectionSettings}
        onSettings={onCollectionSettings}
        onReviewOpen={onReviewOpen}
        onStatus={onStatus}
        onApplied={(newDeckId, built) => onApplied(newDeckId, built)}
      />
    );
  }
  return null;
}
