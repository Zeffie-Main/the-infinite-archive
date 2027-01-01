import type { KitCard } from './data.mjs';

export interface RoleStore {
  file: string;
  byId: ReadonlyMap<string, unknown>;
}

/** The shipped reviewed-role store; a missing file is an empty store, anything else malformed throws. */
export function loadRoleStore(file?: string): RoleStore;
export function roleReviewDocument(store: RoleStore, cards: KitCard[], plan?: unknown): { cards: Record<string, string[]> };
