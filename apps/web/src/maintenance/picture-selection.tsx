import { type PictureSelection, pictureEstimateSchema } from "@mtg-tool/shared";
import { useCallback, useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { SettingsRow } from "./settings-row.js";

type Estimate = ReturnType<typeof pictureEstimateSchema.parse>;
type SetMatch = { setName: string; setCode: string };

export function usePictureSelection(
  enabled: boolean,
  binder?: { collectionId?: string; activeSnapshotId: string | null },
) {
  const [kind, setKind] = useState("binder");
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<SetMatch[]>();
  const [setCode, setSetCode] = useState("");
  const [searchError, setSearchError] = useState(false);
  const [preview, setPreview] = useState<{ key: string; estimate?: Estimate; error?: string }>();
  const [retry, setRetry] = useState(0);
  const query = term.trim();
  useEffect(() => {
    if (kind !== "set" || !query || !enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void readApiJson<{ matches: SetMatch[] }>("/api/sets/search", { params: { q: query }, signal })
        .then((result) => {
          if (signal.aborted) return;
          setSearchError(false);
          setMatches(result.matches);
          setSetCode((current) => (result.matches.some((set) => set.setCode === current) ? current : ""));
        })
        .catch(() => {
          if (signal.aborted) return;
          setSearchError(true);
          setSetCode("");
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, kind, query]);

  const selection: PictureSelection | undefined =
    kind === "binder"
      ? binder && (binder.collectionId ? { collectionId: binder.collectionId } : {})
      : kind === "set"
        ? setCode
          ? { kind, setCode }
          : undefined
        : kind === "decks" || kind === "precons"
          ? { kind }
          : undefined;
  const url = enabled && selection ? "/api/media/estimate?" + new URLSearchParams(selection) : "";
  const key = JSON.stringify([url, kind === "binder" && binder?.activeSnapshotId, retry]);
  useEffect(() => {
    setPreview(undefined);
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readApiJson<unknown>(url, { signal })
      .then((result) => {
        if (!signal.aborted) setPreview({ key, estimate: parseWire(pictureEstimateSchema, result) });
      })
      .catch(() => {
        if (!signal.aborted) setPreview({ key, error: "Could not count the pictures." });
      });
    return () => controller.abort();
  }, [url, key]);
  const current = preview?.key === key ? preview : undefined;
  const reload = useCallback(() => setRetry((value) => value + 1), []);
  return {
    binder: kind === "binder",
    selection,
    reload,
    estimate: current?.estimate,
    reason: selection
      ? (current?.error ?? "Counting pictures…")
      : kind === "binder"
        ? "Choose a binder first."
        : "Choose a set first.",
    controls: (
      <>
        <SettingsRow
          id="picture-kind"
          title="Which pictures?"
          description="Includes both sides for lists and previews."
        >
          <div className="collection-export-controls">
            <select aria-label="Which pictures?" value={kind} onChange={(event) => setKind(event.target.value)}>
              <option value="binder">One binder</option>
              <option value="decks">My decks</option>
              <option value="set">One set</option>
              <option value="precons">All precons</option>
            </select>
          </div>
        </SettingsRow>
        {kind === "set" && (
          <SettingsRow id="picture-set" title="Which set?">
            <div className="collection-export-controls">
              <input
                type="search"
                aria-label="Set name or code"
                placeholder="Set name or code"
                maxLength={200}
                value={term}
                onChange={(event) => {
                  const value = event.target.value;
                  setTerm(value);
                  if (value.trim() === query) return;
                  setSetCode("");
                  setMatches(undefined);
                  setSearchError(false);
                }}
              />
              {query &&
                (searchError ? (
                  <small role="alert">Could not load sets. Try another search.</small>
                ) : !matches ? (
                  <small role="status">Finding sets…</small>
                ) : !matches.length ? (
                  <small role="status">No sets found.</small>
                ) : (
                  <select aria-label="Which set?" value={setCode} onChange={(event) => setSetCode(event.target.value)}>
                    <option value="">Choose a set…</option>
                    {matches.map((set) => (
                      <option key={set.setCode} value={set.setCode}>
                        {set.setName} ({set.setCode.toUpperCase()})
                      </option>
                    ))}
                  </select>
                ))}
            </div>
          </SettingsRow>
        )}
        {current?.error && (
          <button
            type="button"
            className="safety-action safety-action--quiet"
            onClick={() => setRetry((value) => value + 1)}
          >
            Try again
          </button>
        )}
      </>
    ),
  };
}
