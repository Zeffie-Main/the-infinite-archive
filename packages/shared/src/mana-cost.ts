// One display rule for multi-face mana costs: the separator sits between two
// sourced costs, never before an unknown or empty back face (#1345).
export function joinManaCostFaces(faces: readonly (string | null | undefined)[]): string {
  return faces.filter((cost): cost is string => typeof cost === "string" && cost.trim() !== "").join(" // ");
}
