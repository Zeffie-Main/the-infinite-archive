/**
 * Builds the guarded loopback image-read URL for one exact printing face and
 * requested size. The service derives the provider URI from its own catalog, so
 * the URL carries identity only — never a source path or URL.
 */
export function localImageSource(printingId: string, faceIndex: number, size: "small" | "normal"): string {
  return `/api/images/${encodeURIComponent(printingId)}/${faceIndex}/${size}`;
}

/**
 * Picks the image size for one exact face. The wire schema validates that a
 * known small URI carries a value; a face without one needs the normal scan.
 */
export function faceImageSize(face: {
  smallUri?: { state: "known"; value: string } | { state: "unknown"; reason?: string };
}): "small" | "normal" {
  const small = face.smallUri;
  return small?.state === "known" && small.value.length > 0 ? "small" : "normal";
}

/**
 * Picks the cache-first source for an item that carries a provider image URI.
 * When the payload also carries the exact printing, face, and size identity,
 * the verified local cache route is preferred (with provider fallback while
 * online); payloads without that identity keep the provider path unchanged.
 * A picture tile passes "normal", because the small scan blurs there.
 */
export function cardImageSource(
  item: {
    imageUri?: string;
    printingId?: string;
    imageFace?: number;
    imageSize?: "small" | "normal";
  },
  size = item.imageSize,
): string | undefined {
  if (!item.imageUri) return undefined;
  if (item.printingId !== undefined && item.imageFace !== undefined && item.imageSize !== undefined) {
    return localImageSource(item.printingId, item.imageFace, size ?? item.imageSize);
  }
  return item.imageUri;
}
