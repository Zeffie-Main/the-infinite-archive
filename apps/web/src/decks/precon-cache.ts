import type { PreconDetail, PreconFactsResponse, PreconListItem } from "@mtg-tool/shared";
import { readApiJson } from "../api/client.js";
import type { Variant } from "../shared/types.js";

type Values = { list: PreconListItem[]; detail: PreconDetail; facts: PreconFactsResponse };
type Kind = keyof Values;

export class PreconCache {
  private identity: string | null | undefined;
  private values = new Map<string, Values[Kind]>();
  private inFlight = new Map<string, Promise<Values[Kind]>>();
  private listeners = new Set<() => void>();
  // shortcut: keeps every opened precon's printings for the session, bound it if memory ever shows up
  previews = new Map<string, Variant[]>();

  setIdentity(identity: string | null) {
    if (this.identity !== undefined && this.identity !== identity) {
      this.values.clear();
      this.inFlight.clear();
      this.previews = new Map();
      for (const listener of this.listeners) listener();
    }
    this.identity = identity;
  }

  /** False until this session has read the active snapshot once. */
  get identityChecked() {
    return this.identity !== undefined;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get<K extends Kind>(kind: K, id = ""): Values[K] | undefined {
    return this.values.get(`${kind}:${id}`) as Values[K] | undefined;
  }

  async refresh<K extends Kind>(kind: K, id: string, load: () => Promise<Values[K]>) {
    const identity = this.identity;
    const value = await load();
    if (identity !== this.identity) throw new Error("Catalog changed while reading precons");
    this.values.set(`${kind}:${id}`, value);
    return value;
  }

  async read<K extends Kind>(kind: K, id: string, load: () => Promise<Values[K]>, refresh = false) {
    const key = `${kind}:${id}`;
    if (!refresh) {
      const pending = this.inFlight.get(key) as Promise<Values[K]> | undefined;
      if (pending) return pending;
    }
    const request = this.refresh(kind, id, load);
    this.inFlight.set(key, request);
    const clear = () => {
      if (this.inFlight.get(key) === request) this.inFlight.delete(key);
    };
    void request.then(clear, clear);
    return request;
  }
}

export const preconCache = new PreconCache();

let identityCheck: Promise<void> | undefined;

/**
 * Read the active snapshot once per session and share the in-flight read. Detail
 * and facts reuse it; only list navigation or an explicit refresh asks again, so a
 * changed snapshot still clears the values keyed to the old one (#1490).
 */
async function checkIdentity(force = false) {
  if (!force && preconCache.identityChecked) return;
  identityCheck ??= readApiJson<{ active: { snapshotId: string } | null }>("/api/catalog/status")
    .then((status) => preconCache.setIdentity(status.active?.snapshotId ?? null))
    .finally(() => {
      identityCheck = undefined;
    });
  await identityCheck;
}

export async function fetchPreconList(signal?: AbortSignal) {
  await checkIdentity(true);
  return preconCache.refresh(
    "list",
    "",
    async () => (await readApiJson<{ precons: PreconListItem[] }>("/api/precons", { signal })).precons,
  );
}

export async function fetchPreconDetail(id: string, refresh = false) {
  await checkIdentity(refresh);
  return preconCache.read(
    "detail",
    id,
    () => readApiJson<PreconDetail>(`/api/precons/${encodeURIComponent(id)}`),
    refresh,
  );
}

export async function fetchPreconFacts(id: string, refresh = false) {
  await checkIdentity(refresh);
  return preconCache.read(
    "facts",
    id,
    () => readApiJson<PreconFactsResponse>(`/api/precons/${encodeURIComponent(id)}/facts`),
    refresh,
  );
}

export async function recheckPreconIdentity() {
  try {
    await checkIdentity(true);
  } catch {
    // A failed background check keeps the cached view on screen.
  }
}

let prefetchedList: Promise<PreconListItem[]> | undefined;
export function prefetchPreconList() {
  if (!prefetchedList) {
    prefetchedList = fetchPreconList();
    void prefetchedList.catch(() => {});
  }
}
export function takePrefetchedList() {
  const request = prefetchedList;
  prefetchedList = undefined;
  return request;
}
