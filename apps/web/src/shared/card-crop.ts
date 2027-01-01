/** The crop that leaves only the art of the shown face; "" keeps the default crop (#1896). */
export function cardCropClass(typeLine: string | null | undefined, faceIndex = 0): string {
  const face = typeLine?.split(" // ")[Math.max(faceIndex, 0)] ?? "";
  if (/\bPlaneswalker\b/i.test(face)) return "card-crop card-crop--planeswalker";
  if (/\bSaga\b/i.test(face)) return "card-crop card-crop--saga";
  if (/\b(?:Class|Case)\b/i.test(face)) return "card-crop card-crop--class";
  return "";
}
