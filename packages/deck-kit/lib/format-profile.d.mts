// Type declarations for the kit modules the API imports (#607). Runtime stays plain ESM.
export interface FormatProfile {
  id: string;
  version: string | null;
  hash: string;
}

export interface FormatProfileIdentity {
  id: string;
  name: string | null;
  version: string | null;
  effectiveDate: string | null;
  hash: string;
  sourceHash: string | null;
}

export const COMMANDER_PROFILE: FormatProfile;

export function formatProfileIdentity(profile: FormatProfile): FormatProfileIdentity;
