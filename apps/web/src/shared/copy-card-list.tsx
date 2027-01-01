import { useEffect, useRef, useState } from "react";

type CardListLine = { name: string; quantity: number };

export function cardListText(lines: CardListLine[]): string {
  const totals = new Map<string, number>();
  for (const line of lines) totals.set(line.name, (totals.get(line.name) ?? 0) + line.quantity);
  return [...totals].map(([name, quantity]) => `${quantity} ${name}`).join("\n");
}

export function CopyCardListButton({ lines, label }: { lines: CardListLine[]; label: string }) {
  const text = cardListText(lines);
  const [copied, setCopied] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );
  useEffect(() => {
    if (!blocked) return;
    area.current?.focus();
    area.current?.select();
  }, [blocked]);
  if (!text) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setBlocked(false);
      setCopied(true);
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setBlocked(true);
    }
  };
  return (
    <>
      <button type="button" className="secondary-button" onClick={() => void copy()}>
        {copied ? "Copied" : label}
      </button>
      <span role="status" className="visually-hidden">
        {copied ? "Copied." : ""}
      </span>
      {blocked && (
        <>
          <p role="alert">Copying was blocked. Select the list and copy it yourself.</p>
          <textarea ref={area} readOnly aria-label="Missing cards" value={text} />
        </>
      )}
    </>
  );
}
