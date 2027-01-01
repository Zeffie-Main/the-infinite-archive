import type { Finish } from "@mtg-tool/shared";
export type { Finish };

export type PrintingGroup<T> = {
  printingId: string;
  variants: T[];
};

export type LanguagePrintingGroup<T> = PrintingGroup<T> & {
  languagePrintings: PrintingGroup<T>[];
};

const finishOrder: Record<Finish, number> = {
  nonfoil: 0,
  foil: 1,
  etched: 2,
};

export function groupPrintingVariants<T extends { printingId: string; finish: Finish | null }>(
  variants: T[],
): PrintingGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const variant of variants) {
    const group = groups.get(variant.printingId);
    if (group) group.push(variant);
    else groups.set(variant.printingId, [variant]);
  }

  return [...groups.entries()].map(([printingId, printingVariants]) => ({
    printingId,
    variants: [...printingVariants].sort((left, right) => finishRank(left.finish) - finishRank(right.finish)),
  }));
}

export function appendPrintingVariants<T extends { printingId: string; finish: Finish | null }>(
  current: T[],
  incoming: T[],
): T[] {
  const merged = new Map(current.map((variant) => [variantKey(variant), variant]));
  for (const variant of incoming) merged.set(variantKey(variant), variant);
  return [...merged.values()];
}

/** Selects the default visible finish for one exact printing. */
export function preferredFinish<T extends { finish: Finish | null }>(variants: T[]): Finish | null {
  for (const finish of ["nonfoil", "foil", "etched"] as const) {
    if (variants.some((variant) => variant.finish === finish)) return finish;
  }
  return variants[0]?.finish ?? null;
}

/** Honor an exact deck-row finish when present; otherwise use display defaults. */
export function requestedOrPreferredFinish<T extends { finish: Finish | null }>(
  variants: T[],
  requested?: Finish,
): Finish | null {
  return requested && variants.some((variant) => variant.finish === requested) ? requested : preferredFinish(variants);
}

export function groupPrintingLanguages<
  T extends {
    printingId: string;
    finish: Finish | null;
    setCode: string;
    collectorNumber: string;
    canonicalName: string;
    language: string;
  },
>(variants: T[]): LanguagePrintingGroup<T>[] {
  const exactPrintings = groupPrintingVariants(variants);
  const positions = new Map<string, PrintingGroup<T>[]>();
  for (const printing of exactPrintings) {
    const first = printing.variants[0];
    if (!first) continue;
    const key = `${first.setCode.toLocaleLowerCase("en-US")}\u0000${first.collectorNumber}\u0000${first.canonicalName}`;
    const group = positions.get(key);
    if (group) group.push(printing);
    else positions.set(key, [printing]);
  }

  return [...positions.values()].flatMap((languagePrintings) => {
    const english = languagePrintings.find((printing) => printing.variants[0]?.language === "en");
    if (!english) return [];
    return [
      {
        ...english,
        languagePrintings: [...languagePrintings].sort(
          (left, right) =>
            languageRank(left.variants[0]?.language) - languageRank(right.variants[0]?.language) ||
            (left.variants[0]?.language ?? "").localeCompare(right.variants[0]?.language ?? ""),
        ),
      },
    ];
  });
}

/** Builds a single exact-printing group without requiring an English sibling. */
export function groupExactPrinting<
  T extends {
    printingId: string;
    finish: Finish | null;
  },
>(variants: T[], printingId: string): LanguagePrintingGroup<T>[] {
  const exact = groupPrintingVariants(variants.filter((variant) => variant.printingId === printingId))[0];
  return exact ? [{ ...exact, languagePrintings: [exact] }] : [];
}

export function findLanguagePrintingSelection<T extends { printingId: string; language: string }>(
  printings: Array<LanguagePrintingGroup<T>>,
  printingId: string,
): { printingIndex: number; languagePrinting: PrintingGroup<T> | undefined } {
  const matchedIndex = printings.findIndex(
    (printing) =>
      printing.printingId === printingId ||
      printing.languagePrintings.some((languagePrinting) => languagePrinting.printingId === printingId),
  );
  const printingIndex = matchedIndex < 0 ? 0 : matchedIndex;
  const printing = printings[printingIndex];
  return {
    printingIndex,
    languagePrinting:
      printing?.languagePrintings.find((item) => item.printingId === printingId) ??
      printing?.languagePrintings.find((item) => item.variants[0]?.language === "en") ??
      printing?.languagePrintings[0],
  };
}

function variantKey(value: { printingId: string; finish: Finish | null }): string {
  return `${value.printingId}\u0000${value.finish ?? "unknown"}`;
}

function finishRank(finish: Finish | null) {
  return finish === null ? 3 : finishOrder[finish];
}

function languageRank(language: string | undefined) {
  return language === "en" ? 0 : 1;
}
