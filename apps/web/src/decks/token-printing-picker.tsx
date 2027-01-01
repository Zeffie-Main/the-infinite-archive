import {
  type DeckPrintingOption,
  type DeckToken,
  type TokenPrintingOption,
  type TokenPrintingOptionsResponse,
  tokenPrintingOptionsResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { localImageSource } from "../image-source.js";
import { useDialogFocusTrap } from "./dialog-focus.js";
import type { SaveTokenPrinting, TokenPrintingTarget } from "./deck-screen-types.js";
import { PrintingPicker } from "./printing-picker.js";

export type { SaveTokenPrinting, TokenPrintingTarget } from "./deck-screen-types.js";

/** The shared picker's printing shape, fed by the token name/type-line listing. */
export function tokenPrintingChoices(options: readonly TokenPrintingOption[]): DeckPrintingOption[] {
  return options.map((option) => ({
    printingId: option.printingId,
    canonicalName: option.name,
    setCode: option.setCode,
    ...(option.setName ? { setName: option.setName } : {}),
    collectorNumber: option.collectorNumber,
    language: option.lang,
    finish: "nonfoil",
    eligible: true,
    ...(option.faceIndex === undefined
      ? {}
      : {
          images: [
            {
              faceIndex: option.faceIndex,
              normalUri: { state: "unknown" as const, reason: "not-provided" },
              smallUri: {
                state: "known" as const,
                value: localImageSource(option.printingId, option.faceIndex, "small"),
              },
            },
          ],
        }),
  }));
}

export async function readTokenPrintings(
  token: Pick<TokenPrintingTarget, "name" | "typeLine">,
  signal: AbortSignal,
): Promise<TokenPrintingOption[]> {
  const body = await readApiJson<TokenPrintingOptionsResponse>("/api/cards/token-printings", {
    params: { name: token.name, ...(token.typeLine ? { typeLine: token.typeLine } : {}) },
    signal,
  });
  return parseWire(tokenPrintingOptionsResponseSchema, body).options;
}

/** The token a listed printing puts in place of `token`. */
export function tokenReplacement(token: TokenPrintingTarget, source: TokenPrintingOption): DeckToken {
  const typeLine = token.typeLine ?? source.typeLine;
  return {
    relatedScryfallId: source.printingId,
    name: source.name,
    ...(typeLine ? { typeLine } : {}),
    ...(source.faceIndex === undefined
      ? {}
      : { image: { printingId: source.printingId, faceIndex: source.faceIndex } }),
  };
}

/**
 * The token adapter for the one shared printing menu. Tokens have no Oracle
 * identity, so the same picker body is fed the name-based token listing instead.
 */
export function TokenPrintingDialog({
  token,
  currentPrintingId,
  onSave,
  onClose,
}: {
  token: TokenPrintingTarget;
  currentPrintingId?: string;
  onSave: SaveTokenPrinting;
  onClose: () => void;
}) {
  const [sources, setSources] = useState<TokenPrintingOption[]>();
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  useDialogFocusTrap(dialogRef, true, () => closeRef.current?.(), {
    returnFocus: () => document.querySelector<HTMLElement>(`[data-token-id="${token.relatedScryfallId}"] button`),
    lockBodyScroll: true,
  });
  const loadOptions = useCallback(
    async (signal: AbortSignal) => {
      const options = await readTokenPrintings({ name: token.name, typeLine: token.typeLine }, signal);
      setSources(options);
      return tokenPrintingChoices(options);
    },
    [token.name, token.typeLine],
  );
  const choose = (option: DeckPrintingOption): Promise<string> => {
    const source = sources?.find((item) => item.printingId === option.printingId);
    if (!source) return Promise.resolve("This token printing is no longer listed.");
    return onSave(token, tokenReplacement(token, source));
  };
  return (
    <PrintingPicker
      cardName={token.name}
      currentPrintingId={currentPrintingId}
      readOptions={loadOptions}
      onChoose={choose}
      onClose={onClose}
      closeRef={closeRef}
      boxRef={dialogRef}
      dialogLabel={`Choose a printing for ${token.name}`}
      artFallback={token.name}
    />
  );
}
