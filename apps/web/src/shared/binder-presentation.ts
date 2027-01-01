import {
  binderAccentColorSchema,
  binderCoverImageSchema,
  type NamedCollectionSummary,
  namedCollectionRenameResponseSchema,
  parseBinderCoverImage,
} from "@mtg-tool/shared";
import { parseWire, writeApiJson } from "../api/client.js";

/**
 * The old browser-local shape. The binder record now owns the accent and cover;
 * this module reads leftover values and only drops them after the server stores
 * the exact value (or the user replaces it).
 */
export type BinderPresentation = { color: string; image: string | null };

const key = (collectionId: string) => `mtg-tool.binder-presentation.${collectionId}`;

function isBinderImage(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith("data:image/") || value.startsWith("/api/images/"));
}

function isBinderColor(value: string): boolean {
  // Hex is a chosen palette entry; the derived HSL keeps an old binder's
  // stable colour when only its cover is saved.
  return /^#[0-9a-f]{6}$/iu.test(value) || /^hsl\(\d{1,3} 60% 52%\)$/u.test(value);
}

export function loadBinderPresentation(collectionId: string): BinderPresentation | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key(collectionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { color?: unknown; image?: unknown };
    if (typeof parsed.color !== "string" || !isBinderColor(parsed.color)) return null;
    return {
      color: parsed.color,
      image: isBinderImage(parsed.image) ? parsed.image : null,
    };
  } catch {
    return null;
  }
}

/**
 * Fallback only: a store that predates the presentation table still lets the
 * user choose, so the value waits in this browser until the one-time carry-over
 * can store it.
 */
export function saveBinderPresentation(collectionId: string, presentation: BinderPresentation): void {
  try {
    window.localStorage.setItem(key(collectionId), JSON.stringify(presentation));
  } catch {
    /* a full or disabled storage must not fail binder creation */
  }
}

/**
 * A binder created by the named-import apply already exists; store the choices
 * collected by the shared New binder dialog. A pre-facet or failed write keeps
 * them in this browser so the tile still shows the chosen colour and cover.
 */
export async function saveImportedBinderPresentation(
  collectionId: string,
  displayName: string,
  presentation: { accentColor: string; coverImage: string | null },
  writeToken: string,
): Promise<void> {
  const local = { color: presentation.accentColor, image: presentation.coverImage };
  try {
    parseWire(
      namedCollectionRenameResponseSchema,
      await writeApiJson(`/api/collection/named/collections/${encodeURIComponent(collectionId)}`, {
        method: "PATCH",
        body: {
          displayName,
          expectedDisplayName: displayName,
          accentColor: presentation.accentColor,
          coverImage: presentation.coverImage,
        },
        writeToken,
      }),
    );
  } catch {
    // The import itself succeeded; never fail it for a presentation write.
    saveBinderPresentation(collectionId, local);
  }
}

/** Delete is explicit: the binder is gone, so its browser leftovers go too. */
export function removeBinderPresentation(collectionId: string): void {
  try {
    window.localStorage.removeItem(key(collectionId));
  } catch {
    /* a full or disabled storage must not fail the overview */
  }
}

/**
 * Drop only the local fields the server confirmed. A confirmed clear counts:
 * the next tile must not fall back to the old local cover. Any unconfirmed or
 * unrepresentable field (for example a legacy data-URL cover) stays visible.
 */
function sameAccent(local: string, confirmed: string | null): boolean {
  if (confirmed === null) return false;
  const parsed = binderAccentColorSchema.safeParse(local);
  return parsed.success && parsed.data === confirmed;
}
function sameCover(local: string | null, confirmed: string | null): boolean {
  if (local === null || confirmed === null) return local === confirmed;
  const left = parseBinderCoverImage(local),
    right = parseBinderCoverImage(confirmed);
  return (
    left !== null &&
    right !== null &&
    left.printingId === right.printingId &&
    left.faceIndex === right.faceIndex &&
    left.size === right.size
  );
}

export function removeConfirmedBinderPresentation(
  collectionId: string,
  confirmed: { accentColor?: string | null; coverImage?: string | null },
  replaced: { accentColor?: boolean; coverImage?: boolean } = {},
): void {
  const local = loadBinderPresentation(collectionId);
  if (!local) return;
  // A field clears local storage only when the server echoed this same value, or
  // the user explicitly replaced/cleared it. A different local value is not the
  // server's confirmed value and stays visible.
  const accentConfirmed =
    confirmed.accentColor !== undefined &&
    (replaced.accentColor === true || sameAccent(local.color, confirmed.accentColor));
  const coverConfirmed =
    confirmed.coverImage !== undefined &&
    (replaced.coverImage === true || sameCover(local.image, confirmed.coverImage));
  if (!accentConfirmed && !coverConfirmed) return;
  const remainingColor = accentConfirmed ? null : local.color;
  const remainingImage = coverConfirmed ? null : local.image;
  if (remainingColor === null && remainingImage === null) {
    removeBinderPresentation(collectionId);
    return;
  }
  // A remaining image needs a loadable color; use the server's confirmed accent
  // when the local color was the field that got confirmed.
  const color = remainingColor ?? (typeof confirmed.accentColor === "string" ? confirmed.accentColor : local.color);
  saveBinderPresentation(collectionId, { color, image: remainingImage });
}

/**
 * Move representable leftovers into binders the API reported as having no stored
 * value. A stored value is never overwritten: only null fields are sent with the
 * observed values as a precondition, and only the confirmed field is removed.
 * An unrepresentable leftover (legacy data-URL cover) is kept and keeps showing.
 */
export async function carryOverBinderPresentations(
  collections: readonly NamedCollectionSummary[],
  writeToken: string,
): Promise<NamedCollectionSummary[]> {
  if (typeof window === "undefined" || !writeToken) return [...collections];
  const next = [...collections];
  for (const [index, collection] of collections.entries()) {
    let local = loadBinderPresentation(collection.collectionId);
    if (!local) continue;
    // A second tab may already have stored exactly this value.
    const accentMatches = collection.accentColor !== null && sameAccent(local.color, collection.accentColor);
    const coverMatches = collection.coverImage !== null && sameCover(local.image, collection.coverImage);
    if (accentMatches || coverMatches) {
      removeConfirmedBinderPresentation(collection.collectionId, {
        ...(accentMatches ? { accentColor: collection.accentColor } : {}),
        ...(coverMatches ? { coverImage: collection.coverImage } : {}),
      });
      local = loadBinderPresentation(collection.collectionId);
      if (!local) continue;
    }
    const accentColor =
      collection.accentColor === null && binderAccentColorSchema.safeParse(local.color).success
        ? binderAccentColorSchema.parse(local.color)
        : undefined;
    const coverImage =
      collection.coverImage === null && local.image !== null && binderCoverImageSchema.safeParse(local.image).success
        ? local.image
        : undefined;
    // Nothing the server can hold remains: keep the local value and keep showing it.
    if (accentColor === undefined && coverImage === undefined) continue;
    try {
      const body = parseWire(
        namedCollectionRenameResponseSchema,
        await writeApiJson(`/api/collection/named/collections/${encodeURIComponent(collection.collectionId)}`, {
          method: "PATCH",
          body: {
            displayName: collection.displayName,
            expectedDisplayName: collection.displayName,
            expectedAccentColor: collection.accentColor,
            expectedCoverImage: collection.coverImage,
            ...(accentColor === undefined ? {} : { accentColor }),
            ...(coverImage === undefined ? {} : { coverImage }),
          },
          writeToken,
        }),
      );
      next[index] = {
        ...collection,
        accentColor: body.accentColor,
        coverImage: body.coverImage,
      };
      removeConfirmedBinderPresentation(collection.collectionId, {
        ...(accentColor === undefined ? {} : { accentColor: body.accentColor }),
        ...(coverImage === undefined ? {} : { coverImage: body.coverImage }),
      });
    } catch {
      // Keep the local value; the next overview load retries the carry-over.
    }
  }
  return next;
}
