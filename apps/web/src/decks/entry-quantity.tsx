import { useEffect, useRef, useState } from "react";

/** The resting count keeps its existing presentation; editing is opt-in. */
export function DeckEntryQuantity({
  name,
  quantity,
  disabled,
  onSave,
}: {
  name: string;
  quantity: number;
  disabled: boolean;
  onSave: (quantity: number) => Promise<string>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(quantity));
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  const focusTrigger = useRef(false);
  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    }
  }, [editing]);
  useEffect(() => {
    if (editing || !focusTrigger.current) return;
    focusTrigger.current = false;
    trigger.current?.focus();
  }, [editing]);
  const start = () => {
    cancelled.current = false;
    focusTrigger.current = false;
    setDraft(String(quantity));
    setError("");
    setEditing(true);
  };
  const submit = (): boolean => {
    if (cancelled.current || disabled) return false;
    const next = Number(draft);
    if (!draft.trim() || !Number.isSafeInteger(next) || next < 0 || next > 10_000) {
      setError("Enter a whole number from 0 to 10,000.");
      return false;
    }
    cancelled.current = true;
    setEditing(false);
    setError("");
    if (next !== quantity) void onSave(next);
    return true;
  };
  return editing ? (
    <span className="deck-entry-quantity-editor">
      <input
        ref={input}
        className="deck-entry-quantity-input"
        type="text"
        inputMode="numeric"
        aria-label={`Edit ${name} quantity`}
        aria-invalid={Boolean(error)}
        value={draft}
        disabled={disabled}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setError("");
        }}
        onBlur={submit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            focusTrigger.current = true;
            if (!submit()) focusTrigger.current = false;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            focusTrigger.current = true;
            cancelled.current = true;
            setEditing(false);
            setError("");
          }
        }}
      />
      {error && (
        <small className="deck-entry-quantity-error" role="alert">
          {error}
        </small>
      )}
    </span>
  ) : (
    <span className="deck-entry-live-quantity">
      <button
        ref={trigger}
        type="button"
        className="deck-entry-quantity-trigger"
        aria-label={`Edit ${name} quantity`}
        title="Edit quantity"
        disabled={disabled}
        onClick={start}
      >
        {quantity}
      </button>
    </span>
  );
}
