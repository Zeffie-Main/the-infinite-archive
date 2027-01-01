export const CSV_TEXT_ENCODING = "apostrophe-v1";

// An explicit marker distinguishes exported protection from a literal source apostrophe.
export function encodeCsvText(value: string): string {
  return /^[\s]*[=+\-@']|^[\t\r\n]/.test(value) ? `'${value}` : value;
}

export function decodeCsvText(value: string): string {
  return value.startsWith("'") ? value.slice(1) : value;
}

export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}
