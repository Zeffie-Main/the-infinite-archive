import { printingBrowserTextFactsResponseSchema } from "@mtg-tool/shared";
import type { BrowserResult } from "../shared/types.js";

function messageFrom(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const error = (body as { error?: unknown }).error;
  return typeof error === "string" && error.trim() ? error : undefined;
}

/**
 * Validates the shared text-fact projection while retaining the complete
 * independently typed printing-browser envelope for existing presentation.
 */
export function requireBrowserResult(body: unknown): BrowserResult {
  const parsed = printingBrowserTextFactsResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(messageFrom(body) ?? "Printing details from the local service are invalid.");
  }
  return parsed.data as BrowserResult;
}
