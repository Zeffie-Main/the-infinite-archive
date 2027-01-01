export function needsValidation({
  format,
  playableQuantity,
  hasCommander,
  validated,
}: {
  format: string | undefined;
  playableQuantity: number | undefined;
  hasCommander: boolean;
  validated: boolean;
}): boolean {
  return format === "commander-paper-multiplayer" && (playableQuantity ?? 0) >= 100 && hasCommander && !validated;
}
