/** A chosen accent wins; otherwise a stable per-binder color. */
export function binderColor(id: string, chosen?: string | null): string {
  if (chosen) return chosen;
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 60% 52%)`;
}
