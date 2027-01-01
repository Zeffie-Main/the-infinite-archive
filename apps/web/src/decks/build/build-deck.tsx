import {
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckKitBuildRequest,
  type DeckKitBuildResult,
  type DeckKitBuildWishes,
  deckEntryCatalogFactsResponseSchema,
  deckEntrySchema,
} from "@mtg-tool/shared";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { readApiJson, writeApiJson } from "../../api/client.js";
import { CopyCardListButton } from "../../shared/copy-card-list.js";
import { formatMoney } from "../../shared/formatting.js";
import { buildLimitFacts, clearPendingDeckBuild, noGoText, usePendingDeckBuild } from "./build-request.js";
import "./fill-panel.css";

export type BuildTakeSource = Extract<DeckKitBuildResult, { status: "ok" }> & {
  entries: DeckEntry[];
  facts: DeckEntryCatalogFactsResponse["facts"];
};

const commanderDeckSize = 100;
const poolShortage = "The build pool could not supply the deck.";

type NewCards = NonNullable<BuildTakeSource["takes"][number]["newCards"]>;

type Wishes = {
  maxTotal: number | null;
  maxPerCard: number | null;
  themes: string[];
  avoid: string[];
  keep: string[];
  exclude: string[];
  noGos: string[];
} & Pick<
  DeckKitBuildRequest,
  | "minLands"
  | "maxLands"
  | "maxAverageManaValue"
  | "onlyTypes"
  | "leaveOutTypes"
  | "rarities"
  | "amounts"
  | "typeAmounts"
>;

type BuildValues = {
  pool: string;
  bracket: string;
  newCardsBudget: string;
  wishes: Wishes;
};

const emptyWishes: Wishes = {
  maxTotal: null,
  maxPerCard: null,
  themes: [],
  avoid: [],
  keep: [],
  exclude: [],
  noGos: [],
  minLands: null,
  maxLands: null,
  maxAverageManaValue: null,
  onlyTypes: [],
  leaveOutTypes: [],
  rarities: [],
  amounts: [],
  typeAmounts: [],
};

function wishesFromRequest(request: DeckKitBuildRequest): Wishes {
  return {
    maxTotal: request.pool === "any" ? request.maxTotal : null,
    maxPerCard: request.maxPerCard,
    themes: [...request.themes],
    avoid: [...request.avoid],
    keep: [...request.keep],
    exclude: [...request.exclude],
    noGos: [...request.noGos],
    minLands: request.minLands,
    maxLands: request.maxLands,
    maxAverageManaValue: request.maxAverageManaValue,
    onlyTypes: [...request.onlyTypes],
    leaveOutTypes: [...request.leaveOutTypes],
    rarities: [...request.rarities],
    amounts: request.amounts.map((amount) => ({ ...amount })),
    typeAmounts: request.typeAmounts?.map((amount) => ({ ...amount })),
  };
}

function wishesForBody(wishes: Wishes): DeckKitBuildWishes | undefined {
  const body: DeckKitBuildWishes = {};
  if (wishes.maxTotal !== null) body.maxTotal = wishes.maxTotal;
  if (wishes.maxPerCard !== null) body.maxPerCard = wishes.maxPerCard;
  if (wishes.themes.length) body.themes = wishes.themes;
  if (wishes.avoid.length) body.avoid = wishes.avoid;
  if (wishes.keep.length) body.keep = wishes.keep;
  if (wishes.exclude.length) body.exclude = wishes.exclude;
  if (wishes.noGos.length) body.noGos = wishes.noGos;
  if (wishes.minLands !== null) body.minLands = wishes.minLands;
  if (wishes.maxLands !== null) body.maxLands = wishes.maxLands;
  if (wishes.maxAverageManaValue !== null) body.maxAverageManaValue = wishes.maxAverageManaValue;
  if (wishes.onlyTypes.length) body.onlyTypes = wishes.onlyTypes;
  if (wishes.leaveOutTypes.length) body.leaveOutTypes = wishes.leaveOutTypes;
  if (wishes.rarities.length) body.rarities = wishes.rarities;
  if (wishes.amounts.length) body.amounts = wishes.amounts;
  if (wishes.typeAmounts?.length) body.typeAmounts = wishes.typeAmounts;
  return Object.keys(body).length ? body : undefined;
}

const usd = (amount: number) => formatMoney(String(amount), "USD");

function wishLines(wishes: Wishes): string[] {
  const lines: string[] = [];
  if (wishes.maxTotal !== null) lines.push(`In total: up to ${usd(wishes.maxTotal)}, basic lands not counted`);
  if (wishes.maxPerCard !== null) lines.push(`Per card: up to ${usd(wishes.maxPerCard)}`);
  if (wishes.themes.length) lines.push(`Theme: ${wishes.themes.join(", ")}`);
  if (wishes.keep.length) lines.push(`Must have: ${wishes.keep.join(", ")}`);
  lines.push(...buildLimitFacts(wishes).map(({ label, value }) => `${label}: ${value}`));
  if (wishes.avoid.length) lines.push(`Avoid: ${wishes.avoid.join(", ")}`);
  if (wishes.noGos.length) lines.push(`Not wanted: ${wishes.noGos.map(noGoText).join(", ")}`);
  return lines;
}

const priceText = (priceUsd: number | null) => (priceUsd == null ? "price unknown" : `$${priceUsd.toFixed(2)}`);

function newCardsStatus(newCards: NewCards) {
  const count = newCards.cards.reduce((total, card) => total + card.quantity, 0);
  if (count === 0) return "Deck generated. No new cards needed.";
  const missing = newCards.cards
    .filter((card) => card.priceUsd == null)
    .reduce((total, card) => total + card.quantity, 0);
  const cards = `${count} new ${count === 1 ? "card" : "cards"} to buy`;
  if (missing > 0 || newCards.totalUsd == null) {
    return `Deck generated. ${cards}. Total unknown: ${missing} ${missing === 1 ? "card has" : "cards have"} no price.`;
  }
  return `Deck generated. ${cards}, about $${newCards.totalUsd.toFixed(2)}.`;
}

function NewCardsList({ newCards }: { newCards: NewCards }) {
  return (
    <>
      <ul className="fill-panel__new-cards" aria-label="New cards to buy">
        {newCards.cards.map((card) => (
          <li key={card.name}>
            {card.name} × {card.quantity} — {priceText(card.priceUsd)}
            {card.quantity > 1 && card.priceUsd != null ? " each" : ""}
          </li>
        ))}
      </ul>
      <CopyCardListButton lines={newCards.cards.map(({ name, quantity }) => ({ name, quantity }))} label="Copy list" />
    </>
  );
}

export function BuildDeck({
  deckId,
  versionId,
  writeToken,
  fill,
  ready,
  onResult,
}: {
  deckId: string;
  versionId: string;
  writeToken: string;
  fill: boolean;
  ready: boolean;
  onResult: (result: BuildTakeSource, signal: AbortSignal) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [building, setBuilding] = useState(false);
  const [binders, setBinders] = useState<{ collectionId: string; displayName: string }[]>([]);
  const [message, setMessage] = useState("");
  const [partial, setPartial] = useState<{ result: BuildTakeSource; signal: AbortSignal } | null>(null);
  const [finished, setFinished] = useState<NewCards | null>(null);
  const [pool, setPool] = useState("none");
  const [bracket, setBracket] = useState("");
  const [newCardsBudget, setNewCardsBudget] = useState("");
  const [wishes, setWishes] = useState<Wishes>(() => ({ ...emptyWishes }));
  const job = useRef<AbortController>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const generateRef = useRef<HTMLButtonElement>(null);
  const budgetFromWishes = useRef(false);
  const takenRequest = useRef<DeckKitBuildRequest | null>(null);
  const formId = useId();
  const label = fill ? "Fill deck" : "Build deck";

  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void readApiJson<{ destinations?: typeof binders }>("/api/collection/named/destinations", {
      signal: controller.signal,
    }).then(
      ({ destinations }) => setBinders(destinations ?? []),
      () => {
        if (!controller.signal.aborted) setBinders([]);
      },
    );
    return () => controller.abort();
  }, [open]);

  const finish = async (result: BuildTakeSource, signal: AbortSignal, keepOpen = false) => {
    await onResult(result, signal);
    if (signal.aborted) return;
    setPartial(null);
    if (keepOpen) {
      setMessage("");
      setFinished(result.takes[0]?.newCards ?? null);
      return;
    }
    setFinished(null);
    setOpen(false);
    trigger.current?.focus();
  };

  const applyPartial = async () => {
    if (!partial) return;
    try {
      await finish(partial.result, partial.signal, Boolean(partial.result.takes[0]?.newCards));
    } catch (error) {
      setMessage((error as Error).message);
    }
  };

  const cancel = () => {
    setPartial(null);
    setFinished(null);
    job.current?.abort();
    job.current = null;
    setBuilding(false);
    setMessage("");
    setOpen(false);
    trigger.current?.focus();
  };

  const done = () => {
    setPartial(null);
    setFinished(null);
    setMessage("");
    setOpen(false);
    trigger.current?.focus();
  };

  const startBuild = async (values: BuildValues) => {
    if (!ready || job.current) return;
    const bracketNumber = Number(values.bracket) || undefined;
    const amountText = values.newCardsBudget.trim();
    const amount = values.pool === "none" || amountText === "" ? undefined : Number(Number(amountText).toFixed(2));
    const wished = wishesForBody(values.wishes);
    const controller = new AbortController();
    job.current = controller;
    setBuilding(true);
    setMessage("");
    setPartial(null);
    setFinished(null);
    try {
      const result = await writeApiJson<DeckKitBuildResult | BuildTakeSource>(
        `/api/decks/${encodeURIComponent(deckId)}/build`,
        {
          method: "POST",
          writeToken,
          signal: controller.signal,
          body: {
            versionId,
            pool:
              values.pool === "none" || values.pool === "all"
                ? { kind: values.pool }
                : { kind: "binder", namespace: values.pool },
            bracket: bracketNumber,
            ...(amount !== undefined ? { newCardsBudget: amount } : {}),
            ...(wished !== undefined ? { wishes: wished } : {}),
          },
        },
      );
      if (controller.signal.aborted) return;
      switch (result.status) {
        case "ok": {
          const complete = result as BuildTakeSource;
          const entries = complete.entries.map((entry) => deckEntrySchema.parse(entry));
          const facts = deckEntryCatalogFactsResponseSchema.shape.facts.parse(complete.facts);
          const missing = entries.find(
            (entry) =>
              entry.board === "mainboard" &&
              (entry.identity.state !== "known" ||
                !facts.some((fact) => fact.entryId === entry.entryId && fact.art.state === "known")),
          );
          if (missing) throw new Error(`Unable to resolve printing: ${missing.name}.`);
          const take = complete.takes[0];
          const built = { ...complete, entries, facts };
          // The pool could not supply the deck: keep the draft and let the user choose (#1675).
          if (!take?.cards.length) {
            setMessage(
              `${poolShortage} Nothing was changed. ${take?.open.join(" ") ?? ""} Pick a binder with more cards, or use "Any card", then generate again.`,
            );
            break;
          }
          const size = entries
            .filter(({ board }) => board === "commander" || board === "mainboard")
            .reduce((total, entry) => total + entry.quantity, 0);
          if (take.status === "provisional" && size < commanderDeckSize) {
            setPartial({ result: built, signal: controller.signal });
            setMessage(
              `${poolShortage} The result has ${size} of ${commanderDeckSize} cards. ${take.open.join(" ")} Your deck is unchanged until you apply it.`,
            );
            break;
          }
          await finish(built, controller.signal, take.newCards != null);
          break;
        }
        case "missing-card-cache":
          setMessage("Deck-kit card data is unavailable.");
          break;
        case "unsupported-profile":
          setMessage("Build and fill are available for Commander decks only.");
          break;
        case "ambiguous-card":
          setMessage(`Ambiguous card names in the deck-kit data: ${result.cards.map(({ name }) => name).join(", ")}.`);
          break;
      }
    } catch (error) {
      if (!controller.signal.aborted) setMessage((error as Error).message);
    } finally {
      if (job.current === controller) {
        job.current = null;
        setBuilding(false);
      }
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await startBuild({ pool, bracket, newCardsBudget, wishes });
  };

  const pendingRequest = usePendingDeckBuild(deckId);
  useEffect(() => {
    if (!ready || building || !pendingRequest || takenRequest.current === pendingRequest) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || takenRequest.current === pendingRequest) return;
      takenRequest.current = pendingRequest;
      clearPendingDeckBuild(deckId);
      const nextPool = pendingRequest.pool === "any" ? "none" : "all";
      const nextBracket = pendingRequest.bracket === null ? "" : String(pendingRequest.bracket);
      const nextBudget =
        pendingRequest.pool === "collection" && pendingRequest.maxTotal !== null ? String(pendingRequest.maxTotal) : "";
      const nextWishes = wishesFromRequest(pendingRequest);
      setPool(nextPool);
      setBracket(nextBracket);
      setNewCardsBudget(nextBudget);
      setWishes(nextWishes);
      budgetFromWishes.current = false;
      setOpen(true);
      void startBuild({
        pool: nextPool,
        bracket: nextBracket,
        newCardsBudget: nextBudget,
        wishes: nextWishes,
      });
    });
    // StrictMode runs setup, cleanup, setup; only the surviving setup takes the request.
    return () => {
      cancelled = true;
    };
  }, [ready, building, pendingRequest, deckId]);

  const partialNewCards = partial?.result.takes[0]?.newCards ?? null;
  const shownWishes = wishLines(wishes);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="secondary-button build-fill-trigger"
        aria-pressed={open}
        aria-expanded={open}
        aria-controls={formId}
        // aria-disabled keeps focus on the trigger after a build, instead of dropping it to the page.
        aria-disabled={!ready && !open}
        onClick={() => {
          if (!ready && !open) return;
          if (open) cancel();
          else setOpen(true);
        }}
      >
        {label}
      </button>
      <form
        id={formId}
        className="fill-panel"
        hidden={!open}
        aria-labelledby={`${formId}-title`}
        onSubmit={(event) => void submit(event)}
        onKeyDown={(event) => event.key === "Escape" && cancel()}
      >
        <h3 id={`${formId}-title`}>{fill ? "Fill this deck" : "Build this deck"}</h3>
        <fieldset className="fill-panel__field" disabled={building}>
          <legend>Target bracket</legend>
          <div className="fill-panel__tiles">
            {["", "1", "2", "3", "4", "5"].map((value) => (
              <label key={value} className="fill-panel__tile">
                <input
                  type="radio"
                  name="bracket"
                  value={value}
                  checked={bracket === value}
                  onChange={() => setBracket(value)}
                />
                <span data-bracket={value || undefined}>{value || "Any"}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="fill-panel__field">
          Build pool
          <select
            name="pool"
            value={pool}
            disabled={building}
            onChange={(event) => {
              const value = event.target.value;
              const previous = pool;
              setPool(value);
              if (previous === "none" && value !== "none" && wishes.maxTotal !== null) {
                setNewCardsBudget(String(wishes.maxTotal));
                setWishes((current) => ({ ...current, maxTotal: null }));
                budgetFromWishes.current = true;
                return;
              }
              if (value === "none") {
                if (budgetFromWishes.current) {
                  const amountText = newCardsBudget.trim();
                  const amount = amountText === "" ? null : Number(Number(amountText).toFixed(2));
                  setWishes((current) => ({
                    ...current,
                    maxTotal: amount !== null && Number.isFinite(amount) ? amount : null,
                  }));
                }
                budgetFromWishes.current = false;
                setNewCardsBudget("");
              }
            }}
          >
            <option value="none">Any card</option>
            <option value="all">Every binder</option>
            {binders.map(({ collectionId, displayName }) => (
              <option key={collectionId} value={collectionId}>
                {displayName}
              </option>
            ))}
          </select>
        </label>
        {pool !== "none" && (
          <label className="fill-panel__field">
            Spend on new cards ($)
            <input
              type="number"
              name="newCardsBudget"
              min="0.01"
              step="any"
              placeholder="Only cards I own"
              value={newCardsBudget}
              disabled={building}
              onChange={(event) => {
                budgetFromWishes.current = false;
                setNewCardsBudget(event.target.value);
              }}
            />
          </label>
        )}
        {shownWishes.length > 0 && (
          <div className="fill-panel__wishes">
            <h4>Also asked for</h4>
            <ul>
              {shownWishes.map((line, index) => (
                <li key={`${line}-${index}`}>{line}</li>
              ))}
            </ul>
            <button
              type="button"
              className="secondary-button"
              disabled={building}
              onClick={() => {
                setWishes({ ...emptyWishes });
                budgetFromWishes.current = false;
                generateRef.current?.focus();
              }}
            >
              Clear these
            </button>
          </div>
        )}
        <button
          ref={generateRef}
          type="submit"
          className="primary-button fill-panel__generate"
          disabled={building || !ready}
        >
          {building ? "Building…" : "Generate deck"}
        </button>
        <p className="fill-panel__summary">
          Pool:{" "}
          {pool === "none"
            ? "Any card"
            : pool === "all"
              ? "Every binder"
              : (binders.find((b) => b.collectionId === pool)?.displayName ?? pool)}{" "}
          · Bracket: {bracket || "Any"}
          {pool !== "none" && newCardsBudget.trim() !== "" ? ` · New cards: up to $${newCardsBudget.trim()}` : ""}
        </p>
        {finished && !building ? (
          <>
            <p role="status">{newCardsStatus(finished)}</p>
            {finished.cards.length > 0 && <NewCardsList newCards={finished} />}
            <button type="button" className="secondary-button" onClick={done}>
              Done
            </button>
          </>
        ) : (
          <>
            <button type="button" className="secondary-button" onClick={cancel}>
              Cancel
            </button>
            {(building || message) && <p role="status">{building ? "Building…" : message}</p>}
            {partial && !building && partialNewCards && partialNewCards.cards.length > 0 && (
              <NewCardsList newCards={partialNewCards} />
            )}
            {partial && !building && (
              <button type="button" className="secondary-button" onClick={() => void applyPartial()}>
                Apply partial deck
              </button>
            )}
          </>
        )}
      </form>
    </>
  );
}
