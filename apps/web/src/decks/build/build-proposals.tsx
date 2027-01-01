import {
  collectionPrintingCountsSchema,
  type DeckEntry,
  type DeckKitProposal,
  type DeckKitProposalsResult,
  deckEntrySchema,
} from "@mtg-tool/shared";
import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson } from "../../api/client.js";
import { localImageSource } from "../../image-source.js";
import { Icon } from "../../shared/icons.js";
import type { DeckCardNavigation } from "../deck-navigation.js";
import { TokenCardOpenContext } from "./build-tokens-section.js";

type ProposalTarget = {
  deckId: string;
  versionId: string;
  entries: readonly DeckEntry[];
  canApply: boolean;
  appendConstructionRevision: (entries: DeckEntry[], success: string) => Promise<string>;
  reloadDeck: () => Promise<void>;
};

const staleMessage = "The deck changed since these proposals. Refresh to update them.";

export function applyProposalsToEntries(
  entries: readonly DeckEntry[],
  proposals: readonly DeckKitProposal[],
): DeckEntry[] {
  const updated = [...entries];
  for (const { cut, add } of proposals) {
    const index = updated.findIndex((entry) => entry.board === "mainboard" && entry.name === cut.name);
    const entry = updated[index];
    if (!entry || entry.quantity < cut.quantity) throw new Error(`Cannot cut ${cut.name} from the mainboard.`);
    if (!add.oracleId) throw new Error(`${add.name} is not in the app's card data.`);
    if (entry.quantity === cut.quantity) updated.splice(index, 1);
    else updated[index] = { ...entry, quantity: entry.quantity - cut.quantity };
    updated.push(
      deckEntrySchema.parse({
        entryId: crypto.randomUUID(),
        name: add.name,
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: add.oracleId },
        printing: add.printingId
          ? { state: "printing", printingId: add.printingId, finish: { state: "any" } }
          : { state: "unlocked" },
      }),
    );
  }
  return updated;
}

export function BuildProposals(target: ProposalTarget) {
  const [expanded, setExpanded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const disclosure = useRef<HTMLButtonElement>(null);
  const id = useId();
  return (
    <section className="build-proposals">
      <button
        ref={disclosure}
        type="button"
        className="build-panel-toggle"
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="build-panel-title">Suggested swaps</span>
      </button>
      <div id={id} hidden={!expanded}>
        {expanded && (
          <>
            <p className="build-proposal-notice" role="note">
              Swaps are untested and may not perform well.
            </p>
            <ProposalsResult
              key={refresh}
              {...target}
              onRefresh={async (reload) => {
                if (reload) await target.reloadDeck();
                disclosure.current?.focus();
                setRefresh((current) => current + 1);
              }}
            />
          </>
        )}
      </div>
    </section>
  );
}

const swapLabel = ({ cut, add }: DeckKitProposal) => `Cut ${cut.name} → Add ${add.name}`;

function sharesStagedCard(staged: readonly DeckKitProposal[], { cut, add }: DeckKitProposal) {
  return staged.some(
    (change) =>
      [change.cut.name, change.add.name].some((name) => name === cut.name || name === add.name) ||
      change.add.oracleId === add.oracleId,
  );
}

function ProposalArt({
  label,
  name,
  oracleId,
  printingId,
}: {
  label: "Cut" | "Add";
  name: string;
  oracleId?: string | null;
  printingId?: string;
}) {
  const onOpenCard = useContext(TokenCardOpenContext);
  const [failed, setFailed] = useState(false);
  const knownOracleId = oracleId ?? "";
  const open =
    onOpenCard && (knownOracleId || printingId)
      ? () => {
          const reference = { oracleId: knownOracleId, ...(printingId ? { printingId } : {}) };
          const sequence: DeckCardNavigation[] = [
            {
              entryId: `${label}-${printingId ?? knownOracleId}`,
              name,
              oracleId: knownOracleId,
              quantity: 1,
              printingLocked: Boolean(printingId),
              editable: false,
              board: "mainboard",
              ...(printingId ? { printingId } : {}),
            },
          ];
          onOpenCard(reference, sequence, 0);
        }
      : undefined;
  const face =
    printingId && !failed ? (
      <img
        src={localImageSource(printingId, -1, "normal")}
        alt={`${label} ${name}`}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    ) : (
      <span className="build-proposal-art-fallback">{name}</span>
    );
  return (
    <figure className={`build-proposal-art build-proposal-art--${label.toLowerCase()}`}>
      <span className="build-proposal-art-label">{label}</span>
      <span className="build-proposal-art-frame">
        {open ? (
          <button
            type="button"
            className="build-proposal-open"
            aria-label={`View ${label} ${name} card details`}
            onClick={open}
          >
            {face}
          </button>
        ) : (
          face
        )}
      </span>
      <figcaption>{label === "Cut" ? <del title={name}>{name}</del> : <strong title={name}>{name}</strong>}</figcaption>
    </figure>
  );
}

function ProposalRow({
  proposal: { cut, add, reasonSummary },
  owned,
  entries,
  children,
}: {
  proposal: DeckKitProposal;
  owned: number | undefined;
  entries: readonly DeckEntry[];
  children: ReactNode;
}) {
  const cutEntry = entries.find((entry) => entry.board === "mainboard" && entry.name === cut.name);
  return (
    <li>
      <div className="build-proposal-swap">
        <ProposalArt
          label="Cut"
          name={cut.name}
          oracleId={cutEntry?.identity.state === "known" ? cutEntry.identity.oracleId : undefined}
          printingId={cut.printingId}
        />
        <span className="build-proposal-arrow" aria-hidden="true">
          →
        </span>
        <ProposalArt label="Add" name={add.name} oracleId={add.oracleId} printingId={add.printingId} />
      </div>
      {(add.priceUsd !== null || owned !== undefined) && (
        <p className="build-proposal-supplement">
          <small>
            {add.priceUsd !== null && `$${add.priceUsd}`}
            {add.priceUsd !== null && owned !== undefined && " · "}
            {owned !== undefined && `Owned: ${owned}`}
          </small>
        </p>
      )}
      {reasonSummary && (
        <p className="build-proposal-reason">
          <small>{reasonSummary}</small>
        </p>
      )}
      {children}
    </li>
  );
}

function ProposalsResult({
  deckId,
  versionId,
  entries,
  canApply,
  appendConstructionRevision,
  onRefresh,
}: Omit<ProposalTarget, "reloadDeck"> & { onRefresh: (reload: boolean) => Promise<void> }) {
  const [sourceVersion] = useState(versionId);
  const [result, setResult] = useState<DeckKitProposalsResult | "error" | "stale">();
  const [staged, setStaged] = useState<DeckKitProposal[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [owned, setOwned] = useState<Record<string, number>>({});
  const [applyError, setApplyError] = useState("");
  const stale = sourceVersion !== versionId || result === "stale";
  const applyDisabled = stale || !canApply || staged.length === 0;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readApiJson<DeckKitProposalsResult>(`/api/decks/${encodeURIComponent(deckId)}/proposals`, {
      params: { versionId: sourceVersion },
      signal,
    }).then(
      (response) => {
        if (!signal.aborted) setResult(response);
      },
      (error) => {
        if (!signal.aborted) setResult(error instanceof ApiError && error.status === 409 ? "stale" : "error");
      },
    );
    return () => controller.abort();
  }, [deckId, sourceVersion]);

  useEffect(() => {
    if (!result || typeof result === "string" || result.status !== "ok") return;
    const controller = new AbortController();
    const oracleIds = new Set(result.proposals.flatMap(({ add }) => (add.oracleId ? [add.oracleId] : [])));
    for (const oracleId of oracleIds) {
      // Owned counts are a nicety: a failed read just omits the count for that card.
      void readApiJson(`/api/collection/printing-counts?oracleId=${encodeURIComponent(oracleId)}`, {
        signal: controller.signal,
      })
        .then((body) => {
          if (controller.signal.aborted) return;
          const { counts } = parseWire(collectionPrintingCountsSchema, body);
          const total = counts.reduce((sum, count) => sum + count.quantity, 0);
          setOwned((current) => ({ ...current, [oracleId]: total }));
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [result]);

  const apply = async () => {
    if (applyDisabled) return;
    setApplyError("");
    try {
      const updated = applyProposalsToEntries(entries, staged);
      const success = staged.length === 1 ? "Applied 1 proposed change." : `Applied ${staged.length} proposed changes.`;
      const message = await appendConstructionRevision(updated, success);
      if (message.startsWith(success)) setStaged([]);
      else setApplyError(message);
    } catch (error) {
      setApplyError((error as Error).message);
    }
  };

  const ownedFor = ({ add }: DeckKitProposal) => (add.oracleId ? owned[add.oracleId] : undefined);

  return (
    <>
      {stale && <p role="status">{staleMessage}</p>}
      {result && (
        <button type="button" className="secondary-button" onClick={() => void onRefresh(result === "stale")}>
          Refresh
        </button>
      )}
      {!result && <p role="status">Loading proposed changes…</p>}
      {result === "error" && <p role="status">Proposed changes could not be loaded.</p>}
      {result && typeof result !== "string" && result.status === "missing-card-cache" && (
        <p role="status">Proposed changes unavailable: deck-kit card data not found.</p>
      )}
      {result && typeof result !== "string" && result.status === "unsupported-profile" && (
        <p role="status">Proposed changes are available for Commander decks only.</p>
      )}
      {result && typeof result !== "string" && result.status === "ambiguous-card" && (
        <p role="status">
          Ambiguous card names in the deck-kit data: {result.cards.map(({ name }) => name).join(", ")}.
        </p>
      )}
      {result &&
        typeof result !== "string" &&
        result.status === "ok" &&
        (result.proposals.length ? (
          <>
            <p>
              Staged: {staged.length} of {result.proposals.length}
            </p>
            <ul>
              {result.proposals
                .filter(({ id }) => !skipped.includes(id))
                .map((proposal) => {
                  const { id, add } = proposal;
                  const isStaged = staged.some((change) => change.id === id);
                  const reason = !add.oracleId
                    ? "Not in the app's card data"
                    : !isStaged && sharesStagedCard(staged, proposal)
                      ? "Shares a card with a staged change"
                      : "";
                  return (
                    <ProposalRow key={id} proposal={proposal} owned={ownedFor(proposal)} entries={entries}>
                      {reason && <p>{reason}</p>}
                      {isStaged ? (
                        <p className="build-proposal-actions">
                          <Icon name="check" className="ui-icon--label" /> Staged
                          <button
                            type="button"
                            className="secondary-button"
                            aria-label={`Undo staging ${swapLabel(proposal)}`}
                            onClick={() => setStaged((current) => current.filter((change) => change.id !== id))}
                          >
                            Undo
                          </button>
                        </p>
                      ) : (
                        <p className="build-proposal-actions">
                          <button
                            type="button"
                            className="secondary-button"
                            aria-label={`Stage ${swapLabel(proposal)}`}
                            disabled={Boolean(reason)}
                            onClick={() => setStaged((current) => [...current, proposal])}
                          >
                            Stage
                          </button>
                          <button
                            type="button"
                            className="secondary-button"
                            aria-label={`Skip ${swapLabel(proposal)}`}
                            onClick={() => setSkipped((current) => [...current, id])}
                          >
                            Skip
                          </button>
                        </p>
                      )}
                    </ProposalRow>
                  );
                })}
            </ul>
            {skipped.length > 0 && (
              <details className="build-proposal-skipped">
                <summary>Skipped ({skipped.length})</summary>
                <ul>
                  {result.proposals
                    .filter(({ id }) => skipped.includes(id))
                    .map((proposal) => (
                      <ProposalRow key={proposal.id} proposal={proposal} owned={ownedFor(proposal)} entries={entries}>
                        <p className="build-proposal-actions">
                          <button
                            type="button"
                            className="secondary-button"
                            aria-label={`Restore ${swapLabel(proposal)}`}
                            onClick={() => setSkipped((current) => current.filter((id) => id !== proposal.id))}
                          >
                            Restore
                          </button>
                        </p>
                      </ProposalRow>
                    ))}
                </ul>
              </details>
            )}
            <button type="button" className="primary-button" disabled={applyDisabled} onClick={() => void apply()}>
              Apply {staged.length} {staged.length === 1 ? "swap" : "swaps"}
            </button>
            {applyError && <p role="status">{applyError}</p>}
          </>
        ) : (
          <p role="status">No proposed changes for this revision.</p>
        ))}
    </>
  );
}
