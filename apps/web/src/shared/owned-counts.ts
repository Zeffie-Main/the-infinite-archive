import { collectionPrintingCountsSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";

export type OwnedCounts = ReturnType<typeof collectionPrintingCountsSchema.parse>["counts"];

export function inUseThenOwned<T extends { printingId: string }>(
  groups: readonly T[],
  inUse: ReadonlySet<string>,
  counts: OwnedCounts | null | undefined,
): T[] {
  const owned = new Set<string>((counts ?? []).map((row) => row.printingId));
  return [
    ...groups.filter((group) => inUse.has(group.printingId)),
    ...groups.filter((group) => !inUse.has(group.printingId) && owned.has(group.printingId)),
    ...groups.filter((group) => !inUse.has(group.printingId) && !owned.has(group.printingId)),
  ];
}

/** Owned copies of one Oracle card's printings: undefined while reading, null on failure, else the counts. */
export function useOwnedCounts(oracleId?: string): OwnedCounts | null | undefined {
  const [owned, setOwned] = useState<{ oracleId: string; counts: OwnedCounts | null } | null>(null);
  useEffect(() => {
    if (!oracleId) return;
    let active = true;
    const controller = new AbortController();
    const apply = (body: unknown) => {
      if (active) setOwned({ oracleId, counts: parseWire(collectionPrintingCountsSchema, body).counts });
    };
    const fail = () => {
      if (active) setOwned({ oracleId, counts: null });
    };
    readApiJson(`/api/collection/printing-counts?oracleId=${encodeURIComponent(oracleId)}`, {
      signal: controller.signal,
    })
      .then(apply)
      .catch(fail);
    const rereadCopies = () => {
      readApiJson(`/api/collection/printing-counts?oracleId=${encodeURIComponent(oracleId)}`)
        .then(apply)
        .catch(fail);
    };
    window.addEventListener(collectionPublicationChangedEvent, rereadCopies);
    return () => {
      active = false;
      controller.abort();
      window.removeEventListener(collectionPublicationChangedEvent, rereadCopies);
    };
  }, [oracleId]);
  return owned && oracleId && owned.oracleId === oracleId ? owned.counts : undefined;
}
