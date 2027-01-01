import {
  type DeckEntry,
  type DeckKitSocialFlagRow,
  type DeckKitTableFitResult,
  type DeckKitTableFitRow,
  type SocialPolicy,
} from "@mtg-tool/shared";
import { useEffect, useId, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { CardName } from "./build-bracket.js";

type TableFitProps = {
  deckId: string;
  versionId: string;
  entries: readonly DeckEntry[];
  policy: SocialPolicy;
  /** Old free-text table notes, kept as written and never parsed (#467). */
  legacy?: readonly string[];
  onSavePolicy: (policy: SocialPolicy) => Promise<string>;
};

const PREFERENCES = ["neutral", "avoid", "prefer"] as const;
const AREAS: { key: DeckKitTableFitRow["area"]; label: string }[] = [
  { key: "massLandDenial", label: "Mass land denial" },
  { key: "chainedExtraTurns", label: "Chained extra turns" },
  { key: "combos", label: "Combos" },
  { key: "stax", label: "Stax" },
  { key: "freeInteraction", label: "Free interaction" },
];
const STATUS_WORDS = { conflict: "Conflict", fits: "Fits", unknown: "Unknown", neutral: "No preference" } as const;

/** `state` is never chosen by the user: neutral exactly when every field is neutral and nothing is excluded. */
export function withDerivedState(policy: SocialPolicy): SocialPolicy {
  const neutral =
    policy.massLandDenial === "neutral" &&
    policy.chainedExtraTurns === "neutral" &&
    policy.comboTolerance === "neutral" &&
    policy.saltFlags.stax === "neutral" &&
    policy.saltFlags.freeInteraction === "neutral" &&
    policy.excludedCards.length === 0;
  return { ...policy, state: neutral ? "neutral" : "set" };
}

function useTableFit(deckId: string, versionId: string) {
  const [state, setState] = useState<{ versionId: string; result: DeckKitTableFitResult | "error" }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readApiJson<DeckKitTableFitResult>(`/api/decks/${encodeURIComponent(deckId)}/table-fit`, {
      params: { versionId },
      signal,
    }).then(
      (result) => {
        if (!signal.aborted) setState({ versionId, result });
      },
      () => {
        if (!signal.aborted) setState({ versionId, result: "error" });
      },
    );
    return () => controller.abort();
  }, [deckId, versionId]);
  return state?.versionId === versionId ? state.result : undefined;
}

export function BuildTableFit(props: TableFitProps) {
  const result = useTableFit(props.deckId, props.versionId);
  return (
    <section className="build-table-fit" aria-label="Table fit">
      <h3>Table fit</h3>
      <p>{props.policy.state === "neutral" ? "No table preferences set" : "Your table preferences are set."}</p>
      {props.legacy?.map((note) => (
        <p key={note}>Earlier note: “{note}”</p>
      ))}
      <TableFitResult {...props} result={result} />
      {/* Keyed by version so a save, an undo or a newer head resets the draft to the saved policy. */}
      <PolicyEditor key={props.versionId} policy={props.policy} onSavePolicy={props.onSavePolicy} />
    </section>
  );
}

function TableFitResult({
  result,
  policy,
  entries,
}: TableFitProps & { result: DeckKitTableFitResult | "error" | undefined }) {
  if (!result) return <p role="status">Loading table fit…</p>;
  if (result === "error") return <p role="status">Table fit could not be loaded.</p>;
  if (result.status === "missing-card-cache") return <p role="status">Table fit unavailable: card data missing.</p>;
  if (result.status === "unsupported-profile") return <p role="status">Table fit is for Commander decks only.</p>;
  if (result.status === "ambiguous-card") {
    return (
      <p role="status">
        Table fit unavailable: ambiguous card names ({result.cards.map(({ name }) => name).join(", ")}).
      </p>
    );
  }
  const { areas, excluded, flags, timing } = result.tableFit;
  const preferenceOf = (row: DeckKitTableFitRow) => (policy.state === "neutral" ? "neutral" : row.preference);
  return (
    <>
      <ul>
        {AREAS.map(({ key, label }) => {
          const row = areas.find((candidate) => candidate.area === key);
          if (!row) return null;
          return (
            <li key={key}>
              {label}: {preferenceOf(row)} · <strong>{STATUS_WORDS[row.status]}</strong>
              <Evidence row={row} entries={entries} />
            </li>
          );
        })}
        {excluded.map((name) => (
          <li key={name}>
            Excluded card: <CardName name={name} entries={entries} /> · <strong>Conflict</strong>
          </li>
        ))}
      </ul>
      <p>
        Long turns: {timing.longTurns.status === "advisory" ? "Advisory only" : "Unknown"}
        {timing.longTurns.rows.length > 0 && <FlagList rows={timing.longTurns.rows} entries={entries} />}
      </p>
      <p>
        Early combo: {timing.earlyCombo.status === "advisory" ? "Advisory only" : "Unknown"}
        {timing.earlyCombo.rows.length > 0 && <FlagList rows={timing.earlyCombo.rows} entries={entries} />}
      </p>
      {flags.length > 0 && (
        <>
          <h4>Reviewed flags</h4>
          <FlagList rows={flags} entries={entries} />
        </>
      )}
      <p>
        Evidence only: nothing here changes a card, a ranking or the bracket. A missing record is unknown, not clear.
      </p>
    </>
  );
}

function Evidence({ row, entries }: { row: DeckKitTableFitRow; entries: readonly DeckEntry[] }) {
  if (row.count === null) return <div>Evidence unknown. {row.detail}.</div>;
  if (row.cards === null) return <div>{row.count} detected; the cards aren't named.</div>;
  return (
    <div>
      {row.count} detected{row.cards.length > 0 ? ": " : "."}
      {row.cards.map(({ name, quantity }, index) => (
        <span key={name}>
          {index > 0 && ", "}
          <CardName name={name} entries={entries} />
          {quantity > 1 && ` ×${quantity}`}
        </span>
      ))}
    </div>
  );
}

function FlagList({ rows, entries }: { rows: readonly DeckKitSocialFlagRow[]; entries: readonly DeckEntry[] }) {
  return (
    <ul>
      {rows.map((row) => (
        <li key={`${row.name}-${row.flag}`}>
          <CardName name={row.name} entries={entries} /> [{row.flag}] · {row.evidence} · {row.source} · {row.date}
        </li>
      ))}
    </ul>
  );
}

function PolicyEditor({ policy, onSavePolicy }: Pick<TableFitProps, "policy" | "onSavePolicy">) {
  const [draft, setDraft] = useState(policy);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  const next = withDerivedState(draft);
  const dirty = JSON.stringify(next) !== JSON.stringify(policy);
  const set = (patch: Partial<SocialPolicy>) => setDraft({ ...draft, ...patch });
  const select = (
    label: string,
    value: SocialPolicy["massLandDenial"],
    onChange: (value: SocialPolicy["massLandDenial"]) => void,
  ) => (
    <label>
      {label}{" "}
      <select value={value} onChange={(event) => onChange(event.target.value as SocialPolicy["massLandDenial"])}>
        {PREFERENCES.map((preference) => (
          <option key={preference} value={preference}>
            {preference[0]?.toUpperCase()}
            {preference.slice(1)}
          </option>
        ))}
      </select>
    </label>
  );
  // A salt flag is a box: checked is "avoid". A stored "prefer" stays until the box is toggled.
  const salt = (label: string, key: keyof SocialPolicy["saltFlags"]) => (
    <label>
      <input
        type="checkbox"
        checked={draft.saltFlags[key] === "avoid"}
        onChange={(event) =>
          set({ saltFlags: { ...draft.saltFlags, [key]: event.target.checked ? "avoid" : "neutral" } })
        }
      />{" "}
      {label}
    </label>
  );
  const addExcluded = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!draft.excludedCards.some((card) => card.toLowerCase() === trimmed.toLowerCase()))
      set({ excludedCards: [...draft.excludedCards, trimmed] });
    setName("");
  };
  const save = async () => {
    setSaving(true);
    setError("");
    const message = await onSavePolicy(next);
    setSaving(false);
    if (!/^Table preferences (saved|cleared)/.test(message)) setError(message);
  };
  return (
    <form
      className="build-table-fit-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h4>Your table preferences</h4>
      <p>Preferences are evidence only. Only an excluded card is a hard no.</p>
      {select("Mass land denial", draft.massLandDenial, (massLandDenial) => set({ massLandDenial }))}
      {select("Chained extra turns", draft.chainedExtraTurns, (chainedExtraTurns) => set({ chainedExtraTurns }))}
      {select("Combos", draft.comboTolerance, (comboTolerance) => set({ comboTolerance }))}
      {salt("Avoid stax", "stax")}
      {salt("Avoid free interaction", "freeInteraction")}
      <fieldset>
        <legend>Excluded cards</legend>
        <ul>
          {draft.excludedCards.map((card) => (
            <li key={card}>
              {card}{" "}
              <button
                type="button"
                className="secondary-button"
                aria-label={`Remove ${card}`}
                onClick={() => set({ excludedCards: draft.excludedCards.filter((candidate) => candidate !== card) })}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        <label htmlFor={id}>Card name </label>
        <input
          id={id}
          value={name}
          maxLength={1000}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addExcluded();
            }
          }}
        />{" "}
        <button
          type="button"
          className="secondary-button"
          disabled={!name.trim() || draft.excludedCards.length >= 1000}
          onClick={addExcluded}
        >
          Exclude
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="primary-button" disabled={saving || !dirty}>
        Save preferences
      </button>
    </form>
  );
}
