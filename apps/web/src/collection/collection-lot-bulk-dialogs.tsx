import {
  collectionConditionSchema,
  collectionLanguageSchema,
  type Finish,
  finishSchema,
  type NamedCollectionLotBulkResponse,
  type NamedCollectionLotEditFields,
  namedCollectionLotBulkResponseSchema,
  type NamedCollectionSelectionLot,
} from "@mtg-tool/shared";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { finishLabel, formatCondition, languageName } from "../shared/formatting.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import { SearchFilterPills, SearchFilterRow } from "../shared/search-filter-panel.js";
import { BinderChoice, type OtherBinder } from "./binder-choice.js";
import "./collection-retirement.css";
import "./collection-lot-correction-dialog.css";
import "./collection-selection.css";

const MIXED = "__mixed__";
type Condition = (typeof collectionConditionSchema.options)[number];
type Language = (typeof collectionLanguageSchema.options)[number];
type MarkKey = "proxy" | "signed" | "altered" | "misprint";

export function cardCountText(count: number) {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "card" : "cards"}`;
}

type BulkFailure = { message: string; reload: boolean };

type BulkWriteOutcome =
  | { ok: true; result: NamedCollectionLotBulkResponse }
  | { ok: false; status: number; code?: string; failure: BulkFailure };

async function submitBulkLots(collectionId: string, writeToken: string, body: unknown): Promise<BulkWriteOutcome> {
  try {
    const result = parseWire(
      namedCollectionLotBulkResponseSchema,
      await writeApiJson<unknown>(`/api/collection/named/collections/${encodeURIComponent(collectionId)}/lots/bulk`, {
        method: "POST",
        body,
        writeToken,
      }),
    );
    return { ok: true, result };
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 0;
    const code = error instanceof ApiError ? error.code : undefined;
    return {
      ok: false,
      status,
      ...(code === undefined ? {} : { code }),
      failure: {
        message: status
          ? (error as Error).message || `Request failed (${status})`
          : "The change could not be confirmed. Reload the binder to check its result.",
        reload: status === 409 || status === 0,
      },
    };
  }
}

function selectionLots(lots: readonly NamedCollectionSelectionLot[], expectedActiveSnapshotId: string) {
  return lots.map((lot) => ({
    lotId: lot.lotId,
    quantity: lot.quantity,
    expectedActiveSnapshotId,
  }));
}

function allSame<T>(values: readonly T[]) {
  const mixed = values.some((value) => value !== values[0]);
  return { mixed, value: values[0] };
}

function useBulkDialog(
  trigger: HTMLElement | null,
  onClose: () => void,
  writing: { current: boolean },
  pending: boolean,
) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (!writing.current) onClose();
  };
  const backdrop = useBackdropDismiss(close, !pending);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    cancel.current?.focus();
    return () => {
      element.close();
      restore();
      window.requestAnimationFrame(() => {
        if (trigger?.isConnected && !trigger.closest("[hidden], [inert]")) trigger.focus({ preventScroll: true });
      });
    };
  }, [trigger]);
  return { dialog, cancel, close, backdrop };
}

function BulkDialogActions({
  cancel,
  pending,
  failure,
  verb,
  ready,
  onClose,
  onReload,
}: {
  cancel: RefObject<HTMLButtonElement | null>;
  pending: boolean;
  failure: BulkFailure | null;
  verb: string;
  ready: boolean;
  onClose: () => void;
  onReload: () => void;
}) {
  return (
    <div className="collection-retirement-dialog-actions">
      <button type="button" className="secondary-button" ref={cancel} aria-disabled={pending} onClick={onClose}>
        Cancel
      </button>
      {failure?.reload ? (
        <button type="button" className="primary-button" onClick={onReload}>
          Reload
        </button>
      ) : (
        <button type="submit" className="primary-button" disabled={!ready || pending}>
          {verb}
        </button>
      )}
    </div>
  );
}

function BulkFailure({ failure }: { failure: BulkFailure | null }) {
  if (!failure) return null;
  return (
    <p className="collection-retirement-dialog-error" role="alert">
      {failure.message}
    </p>
  );
}

/** Moves or copies every selected physical copy to one binder. */
export function CollectionLotBulkTransferDialog({
  action,
  count,
  lots,
  collectionId,
  expectedActiveSnapshotId,
  writeToken,
  trigger,
  onClose,
  onReload,
  onDone,
}: {
  action: "move" | "copy";
  count: number;
  lots: readonly NamedCollectionSelectionLot[];
  collectionId: string;
  expectedActiveSnapshotId: string;
  writeToken: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onReload: () => void;
  onDone: (result: NamedCollectionLotBulkResponse, targetName: string | null) => void;
}) {
  const [target, setTarget] = useState<OtherBinder | undefined>(undefined);
  const titleId = useId();
  const verb = action === "move" ? "Move" : "Copy";
  const writing = useRef(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<BulkFailure | null>(null);
  const { dialog, cancel, close, backdrop } = useBulkDialog(trigger, onClose, writing, pending);
  const submit = async () => {
    if (writing.current || !writeToken || !target || failure?.reload) return;
    writing.current = true;
    cancel.current?.focus();
    setPending(true);
    setFailure(null);
    try {
      const outcome = await submitBulkLots(collectionId, writeToken, {
        action,
        lots: selectionLots(lots, expectedActiveSnapshotId),
        target: { collectionId: target.id, expectedActiveSnapshotId: target.activeSnapshotId },
      });
      if (outcome.ok) {
        writing.current = false;
        onDone(outcome.result, target.displayName);
      } else {
        setFailure(outcome.failure);
      }
    } finally {
      writing.current = false;
      setPending(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog collection-bulk-transfer"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (writing.current) event.preventDefault();
        }
        containFocus(event.currentTarget, event);
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="collection-retirement-dialog-head">
          <h2 id={titleId}>
            {verb} {cardCountText(count)}
          </h2>
        </header>
        <div className="collection-retirement-dialog-body">
          <BinderChoice
            collectionId={collectionId}
            writeToken={writeToken}
            disabled={pending}
            onSelect={(binder) => {
              setTarget(binder);
              setFailure(null);
            }}
          />
          <BulkFailure failure={failure} />
          {pending && (
            <p role="status" className="collection-retirement-dialog-status">
              {action === "move" ? "Moving…" : "Copying…"}
            </p>
          )}
        </div>
        <BulkDialogActions
          cancel={cancel}
          pending={pending}
          failure={failure}
          verb={verb}
          ready={Boolean(writeToken) && Boolean(target) && !failure?.reload}
          onClose={close}
          onReload={onReload}
        />
      </form>
    </dialog>
  );
}

/** Asks once before removing every selected physical copy from the binder. */
export function CollectionLotBulkRemoveDialog({
  count,
  lots,
  collectionId,
  expectedActiveSnapshotId,
  writeToken,
  trigger,
  onClose,
  onReload,
  onDone,
}: {
  count: number;
  lots: readonly NamedCollectionSelectionLot[];
  collectionId: string;
  expectedActiveSnapshotId: string;
  writeToken: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onReload: () => void;
  onDone: (result: NamedCollectionLotBulkResponse) => void;
}) {
  const titleId = useId();
  const writing = useRef(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<BulkFailure | null>(null);
  const { dialog, cancel, close, backdrop } = useBulkDialog(trigger, onClose, writing, pending);
  const submit = async () => {
    if (writing.current || !writeToken || failure?.reload) return;
    writing.current = true;
    cancel.current?.focus();
    setPending(true);
    setFailure(null);
    try {
      const outcome = await submitBulkLots(collectionId, writeToken, {
        action: "remove",
        lots: selectionLots(lots, expectedActiveSnapshotId),
      });
      if (outcome.ok) {
        writing.current = false;
        onDone(outcome.result);
      } else {
        setFailure(outcome.failure);
      }
    } finally {
      writing.current = false;
      setPending(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="collection-retirement-dialog-head">
          <h2 id={titleId}>Remove {cardCountText(count)}?</h2>
        </header>
        <div className="collection-retirement-dialog-body">
          <p>They leave this binder. You can undo this right after.</p>
          <BulkFailure failure={failure} />
          {pending && (
            <p role="status" className="collection-retirement-dialog-status">
              Removing…
            </p>
          )}
        </div>
        <BulkDialogActions
          cancel={cancel}
          pending={pending}
          failure={failure}
          verb="Remove"
          ready={Boolean(writeToken) && !failure?.reload}
          onClose={close}
          onReload={onReload}
        />
      </form>
    </dialog>
  );
}

/** Edits only the attributes the user touched across all selected lots. */
export function CollectionLotBulkEditDialog({
  count,
  lots,
  collectionId,
  expectedActiveSnapshotId,
  writeToken,
  trigger,
  onClose,
  onReload,
  onDone,
}: {
  count: number;
  lots: readonly NamedCollectionSelectionLot[];
  collectionId: string;
  expectedActiveSnapshotId: string;
  writeToken: string;
  trigger: HTMLElement | null;
  onClose: () => void;
  onReload: () => void;
  onDone: (result: NamedCollectionLotBulkResponse) => void;
}) {
  const titleId = useId();
  const fieldId = useId();
  const writing = useRef(false);
  const [pending, setPending] = useState(false);
  const { dialog, cancel, close, backdrop } = useBulkDialog(trigger, onClose, writing, pending);
  const finishInitial = allSame(lots.map((lot) => lot.finish));
  const conditionInitial = allSame(lots.map((lot) => lot.condition));
  const languageInitial = allSame(lots.map((lot) => lot.language ?? ""));
  const priceAmounts = lots.map((lot) => lot.purchasePriceAmount ?? "");
  const priceInitial = allSame(priceAmounts);
  const currencies = new Set(lots.map((lot) => lot.purchasePriceCurrency ?? "USD"));
  const currency = currencies.size === 1 ? [...currencies][0]! : "USD";
  const markInitial = (key: MarkKey) => allSame(lots.map((lot) => lot[key]));
  const [finish, setFinish] = useState<Finish | undefined>(finishInitial.value);
  const [condition, setCondition] = useState<Condition | typeof MIXED>(
    conditionInitial.mixed ? MIXED : (conditionInitial.value as Condition),
  );
  const [language, setLanguage] = useState<Language | "" | typeof MIXED>(
    languageInitial.mixed ? MIXED : (languageInitial.value as Language | ""),
  );
  const [price, setPrice] = useState(priceInitial.mixed ? "" : (priceInitial.value ?? ""));
  const [marks, setMarks] = useState<Record<MarkKey, boolean>>(() => ({
    proxy: markInitial("proxy").value === true,
    signed: markInitial("signed").value === true,
    altered: markInitial("altered").value === true,
    misprint: markInitial("misprint").value === true,
  }));
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<BulkFailure | null>(null);
  const [saveError, setSaveError] = useState("");
  const touch = (field: string) => {
    setTouched((current) => new Set(current).add(field));
    setSaveError("");
  };
  const markMixed = (key: MarkKey) => markInitial(key).mixed && !touched.has(key);
  const changeMark = (key: MarkKey, checked: boolean) => {
    setMarks((current) => ({ ...current, [key]: checked }));
    touch(key);
  };
  const changes = (): NamedCollectionLotEditFields => {
    const result: NamedCollectionLotEditFields = {};
    if (touched.has("finish") && finish) result.finish = finish;
    if (touched.has("condition") && condition !== MIXED) result.condition = condition;
    if (touched.has("language") && language !== MIXED && language !== "") result.language = language;
    if (touched.has("price")) {
      const amount = price.trim();
      result.purchasePrice = amount ? { amount, currency } : null;
    }
    for (const key of ["proxy", "signed", "altered", "misprint"] as const)
      if (touched.has(key)) result[key] = marks[key];
    return result;
  };
  const ready =
    Boolean(writeToken) &&
    touched.size > 0 &&
    !failure?.reload &&
    !(touched.has("finish") && !finish) &&
    !(touched.has("condition") && condition === MIXED) &&
    !(touched.has("language") && language === MIXED);
  const submit = async () => {
    if (writing.current || !ready) return;
    const nextChanges = changes();
    if (Object.keys(nextChanges).length === 0) return;
    writing.current = true;
    cancel.current?.focus();
    setPending(true);
    setFailure(null);
    setSaveError("");
    try {
      const outcome = await submitBulkLots(collectionId, writeToken, {
        action: "edit",
        lots: selectionLots(lots, expectedActiveSnapshotId),
        changes: nextChanges,
      });
      if (outcome.ok) {
        writing.current = false;
        onDone(outcome.result);
      } else if (outcome.status === 400 && outcome.code === "invalid-manual-holding" && touched.has("finish")) {
        setSaveError("One of these cards does not come in that finish. Nothing was changed.");
      } else {
        setFailure(outcome.failure);
      }
    } finally {
      writing.current = false;
      setPending(false);
    }
  };
  const conditionOptions = [
    ...new Set([...collectionConditionSchema.options, conditionInitial.mixed ? "" : conditionInitial.value]),
  ].filter(Boolean) as Condition[];
  const languageOptions = [
    ...new Set([...collectionLanguageSchema.options, languageInitial.mixed ? "" : languageInitial.value]),
  ].filter(Boolean) as Language[];
  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog collection-bulk-edit"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (writing.current) event.preventDefault();
        }
        containFocus(event.currentTarget, event);
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="collection-retirement-dialog-head">
          <h2 id={titleId}>Edit {cardCountText(count)}</h2>
        </header>
        <div className="collection-retirement-dialog-body">
          <SearchFilterRow label="Finish">
            <SearchFilterPills label="Finish">
              {finishInitial.mixed && !touched.has("finish") && (
                <span className="collection-bulk-edit-mixed" role="status">
                  Mixed
                </span>
              )}
              {finishSchema.options.map((option) => (
                <button
                  type="button"
                  key={option}
                  aria-pressed={finish === option && (touched.has("finish") || !finishInitial.mixed)}
                  disabled={pending}
                  onClick={() => {
                    setFinish(option);
                    touch("finish");
                  }}
                >
                  {finishLabel(option)}
                </button>
              ))}
            </SearchFilterPills>
          </SearchFilterRow>
          <SearchFilterRow label="Condition" htmlFor={`${fieldId}-condition`}>
            <select
              id={`${fieldId}-condition`}
              value={condition}
              disabled={pending}
              onChange={(event) => {
                setCondition(event.currentTarget.value as Condition);
                touch("condition");
              }}
            >
              {conditionInitial.mixed && <option value={MIXED}>Mixed</option>}
              {conditionOptions.map((option) => (
                <option key={option} value={option}>
                  {formatCondition(option)}
                </option>
              ))}
            </select>
          </SearchFilterRow>
          <SearchFilterRow label="Language" htmlFor={`${fieldId}-language`}>
            <select
              id={`${fieldId}-language`}
              value={language}
              disabled={pending}
              onChange={(event) => {
                setLanguage(event.currentTarget.value as Language);
                touch("language");
              }}
            >
              {languageInitial.mixed && <option value={MIXED}>Mixed</option>}
              {!languageInitial.mixed && languageInitial.value === "" && <option value="">Unknown</option>}
              {languageOptions.map((option) => (
                <option key={option} value={option}>
                  {languageName(option)}
                </option>
              ))}
            </select>
          </SearchFilterRow>
          <SearchFilterRow label={`Purchase price (${currency})`} htmlFor={`${fieldId}-price`}>
            <input
              id={`${fieldId}-price`}
              type="text"
              inputMode="decimal"
              value={price}
              placeholder={priceInitial.mixed ? "Mixed" : undefined}
              disabled={pending}
              onChange={(event) => {
                setPrice(event.currentTarget.value);
                touch("price");
              }}
            />
          </SearchFilterRow>
          <SearchFilterRow label="Marks">
            <div className="collection-bulk-edit-marks">
              {(
                [
                  ["proxy", "Proxy"],
                  ["signed", "Signed"],
                  ["altered", "Altered"],
                  ["misprint", "Misprint"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={marks[key]}
                    ref={(input) => {
                      if (input) input.indeterminate = markMixed(key);
                    }}
                    disabled={pending}
                    onChange={(event) => changeMark(key, event.currentTarget.checked)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </SearchFilterRow>
          <BulkFailure failure={failure} />
          {saveError && (
            <p className="collection-retirement-dialog-error" role="alert">
              {saveError}
            </p>
          )}
          {pending && (
            <p role="status" className="collection-retirement-dialog-status">
              Saving…
            </p>
          )}
        </div>
        <BulkDialogActions
          cancel={cancel}
          pending={pending}
          failure={failure}
          verb="Save"
          ready={ready}
          onClose={close}
          onReload={onReload}
        />
      </form>
    </dialog>
  );
}
