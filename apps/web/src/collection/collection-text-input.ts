const MAX_TEXT_BYTES = 25 * 1024 * 1024;
const QUANTITY_PREFIX = /^(?:[+-]?\d|\.\d)/;
const QUANTITY_AND_NAME = /^(\d+)(?:x)?\s+(.+)$/;
const PRINTING_SUFFIX = /^(.*)\s+\(([^()]*)\)\s+(\S+)$/;
const FINISH_SUFFIX = /\s+\*([^*]+)\*$/;
const ANY_FINISH_MARKER = /\*[^*]*\*/;
const UNSUPPORTED_QUALIFIER = /\s+(?:\[[^\]]*\]|\{[^}]*\}|<[^>]*>|#\S+\s*$)/;
const SET_CODE = /^[a-z0-9]{1,16}$/i;
const MAX_COLLECTOR_NUMBER_LENGTH = 100;

type TextRow = {
  quantity: number;
  name: string;
  setCode?: string;
  collectorNumber?: string;
  finish?: "foil" | "etched";
};

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function malformed(lineNumber: number, message: string): never {
  throw new Error(`Line ${lineNumber}: ${message}`);
}

/**
 * Parse the optional ManaBox deck-text qualifiers used by the project's own
 * deck files: a complete trailing `Name (SET) collector-number` selector and a
 * trailing `*F*` foil or `*E*` etched finish marker. A trailing parenthetical without a collector
 * number belongs to the literal card name and is never stripped, guessed as a
 * base card, or replaced with a default printing. Unsupported qualifiers are
 * refused rather than folded into a name.
 */
function parseNameAndQualifiers(lineNumber: number, cardText: string): Omit<TextRow, "quantity"> {
  let rest = cardText;
  let finish: "foil" | "etched" | undefined;

  const finishMatch = FINISH_SUFFIX.exec(rest);
  if (finishMatch) {
    const marker = finishMatch[1]!.toLocaleUpperCase("en-US");
    if (marker !== "F" && marker !== "E") {
      malformed(lineNumber, `unsupported finish marker "*${finishMatch[1]}*"; use *F* for foil or *E* for etched.`);
    }
    finish = marker === "E" ? "etched" : "foil";
    rest = rest.slice(0, finishMatch.index).trimEnd();
    if (!rest) malformed(lineNumber, "finish marker must follow a card name.");
  }
  if (ANY_FINISH_MARKER.test(rest)) {
    malformed(lineNumber, "unsupported finish marker; use a single trailing *F* for foil or *E* for etched.");
  }
  if (UNSUPPORTED_QUALIFIER.test(rest)) {
    malformed(lineNumber, "unsupported printing qualifier; use Name (SET) collector-number.");
  }

  const printingMatch = PRINTING_SUFFIX.exec(rest);
  if (printingMatch) {
    const name = printingMatch[1]!.trim();
    const setCode = printingMatch[2]!.trim();
    const collectorNumber = printingMatch[3]!.trim();
    if (!name) malformed(lineNumber, "printing details must follow a card name.");
    if (!SET_CODE.test(setCode)) {
      malformed(lineNumber, `set code ${JSON.stringify(setCode)} must be 1-16 letters or digits.`);
    }
    if (collectorNumber.length > MAX_COLLECTOR_NUMBER_LENGTH) {
      malformed(lineNumber, "collector number is too long.");
    }
    return {
      name,
      setCode: setCode.toLocaleLowerCase("en-US"),
      collectorNumber,
      ...(finish ? { finish } : {}),
    };
  }

  return { name: rest, ...(finish ? { finish } : {}) };
}

/**
 * Return the 1-based text line number of every nonblank line, in order, using
 * the same split and blank-line rule as collectionTextToCsv. CSV data row R
 * (rowNumber R, header counted as row 1) came from text line `result[R - 2]`.
 */
export function collectionTextLineNumbers(text: string): number[] {
  const lineNumbers: number[] = [];
  for (const [index, rawLine] of text.split(/\r\n|\n|\r/).entries()) {
    if (!rawLine.trim()) continue;
    lineNumbers.push(index + 1);
  }
  return lineNumbers;
}

/**
 * Convert plain card-list text into the minimal generic collection CSV.
 *
 * Each nonblank line is either a bare card name or a positive safe-integer
 * quantity followed by an optional `x`, whitespace, and a card name. A name may
 * end with the complete project deck-text printing suffix `(SET)
 * collector-number` and/or the explicit `*F*` foil or `*E*` etched marker. A trailing
 * parenthetical without a collector number is literal name text, so it is
 * preserved rather than stripped or resolved to a default printing. Names are
 * trimmed but otherwise preserved exactly, including qualified names, and
 * duplicate lines remain independent rows. Name-only, quantity-only and
 * duplicate output keeps the original two-column bytes; printing columns appear
 * only when at least one row supplies them, and no language, finish or default
 * printing is invented. CSV-looking input is not detected or rewritten here.
 */
export function collectionTextToCsv(text: string): string {
  if (text.includes("\u0000")) throw new Error("Text input cannot contain NUL characters.");
  if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) {
    throw new Error("Text input must be 25 MiB or smaller.");
  }

  const rows: TextRow[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line) continue;

    const lineNumber = index + 1;
    if (!QUANTITY_PREFIX.test(line)) {
      rows.push({ quantity: 1, ...parseNameAndQualifiers(lineNumber, line) });
      continue;
    }

    const match = QUANTITY_AND_NAME.exec(line);
    if (!match) {
      if (/^[+-]?\d+(?:x)?$/.test(line)) {
        throw new Error(`Line ${lineNumber}: quantity must be followed by a card name.`);
      }
      throw new Error(`Line ${lineNumber}: quantity must be a positive whole number.`);
    }

    const quantity = Number(match[1]!);
    const name = match[2]!.trim();
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new Error(`Line ${lineNumber}: quantity must be a positive whole number.`);
    }
    if (!name) throw new Error(`Line ${lineNumber}: quantity must be followed by a card name.`);

    rows.push({ quantity, ...parseNameAndQualifiers(lineNumber, name) });
  }

  if (rows.length === 0) throw new Error("Enter at least one card name.");

  const hasPrinting = rows.some((row) => row.setCode !== undefined);
  const hasFinish = rows.some((row) => row.finish !== undefined);
  const headers = [
    "quantity",
    "name",
    ...(hasPrinting ? ["set_code", "collector_number"] : []),
    ...(hasFinish ? ["finish"] : []),
  ];
  const outputRows = rows.map((row) => {
    const fields = [String(row.quantity), csvField(row.name)];
    if (hasPrinting) fields.push(row.setCode ?? "", row.collectorNumber ? csvField(row.collectorNumber) : "");
    if (hasFinish) fields.push(row.finish ?? "");
    return fields.join(",");
  });
  return [headers.join(","), ...outputRows].join("\n") + "\n";
}
