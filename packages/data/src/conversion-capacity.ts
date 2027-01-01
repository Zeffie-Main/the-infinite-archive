// Pure conversion-capacity arithmetic and wire-safe detail metadata.
import { z } from "zod";

export const conversionCapacityEstimate = "8x-input-plus-256MiB-not-a-reservation" as const;
const reserveBytes = 256n * 1024n * 1024n;
const nonnegativeDecimal = /^(?:0|[1-9][0-9]{0,39})$/u;

/** Conservative measured headroom; never a reservation or backup authority. */
export interface ConversionCapacityDetails {
  availableBytes: string;
  requiredAdditionalBytes: string;
  sourceBytes: number;
  estimate: typeof conversionCapacityEstimate;
  sufficient: boolean;
}

/** Success compatibility shape returned by the existing conversion assertion. */
export type ConversionCapacitySuccess = Omit<ConversionCapacityDetails, "sufficient">;

export function assertConversionSourceBytes(sourceBytes: number): number {
  if (!Number.isSafeInteger(sourceBytes) || sourceBytes < 0)
    throw new RangeError("Conversion source bytes must be a safe nonnegative integer");
  return sourceBytes;
}

/** Exact 8x input plus a fixed 256 MiB safety reserve. */
export function conversionRequiredAdditionalBytes(sourceBytes: number): bigint {
  return BigInt(assertConversionSourceBytes(sourceBytes)) * 8n + reserveBytes;
}

export function conversionCapacityDetails(
  sourceBytes: number,
  availableBytes: bigint,
): ConversionCapacityDetails {
  assertConversionSourceBytes(sourceBytes);
  if (availableBytes < 0n) throw new RangeError("Available bytes must be nonnegative");
  const required = conversionRequiredAdditionalBytes(sourceBytes);
  return {
    availableBytes: availableBytes.toString(),
    requiredAdditionalBytes: required.toString(),
    sourceBytes,
    estimate: conversionCapacityEstimate,
    sufficient: availableBytes >= required,
  };
}

/** Strict decimal/formula validation for worker and parent-boundary metadata. */
export const conversionCapacityDetailsSchema = z
  .strictObject({
    availableBytes: z.string().regex(nonnegativeDecimal),
    requiredAdditionalBytes: z.string().regex(nonnegativeDecimal),
    sourceBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    estimate: z.literal(conversionCapacityEstimate),
    sufficient: z.boolean(),
  })
  .superRefine((value, context) => {
    if (
      !nonnegativeDecimal.test(value.availableBytes) ||
      !nonnegativeDecimal.test(value.requiredAdditionalBytes) ||
      !Number.isSafeInteger(value.sourceBytes) ||
      value.sourceBytes < 0
    )
      return;
    const required = conversionRequiredAdditionalBytes(value.sourceBytes);
    if (BigInt(value.requiredAdditionalBytes) !== required)
      context.addIssue({
        code: "custom",
        message: "Conversion capacity must equal 8x source bytes plus 256 MiB",
      });
    if (value.sufficient !== (BigInt(value.availableBytes) >= required))
      context.addIssue({ code: "custom", message: "Conversion capacity sufficiency is inconsistent" });
  });

export class InsufficientConversionCapacityError extends Error {
  readonly code = "insufficient-conversion-capacity";
  readonly capacity: ConversionCapacityDetails;

  constructor(capacity: ConversionCapacityDetails) {
    const required = capacity.requiredAdditionalBytes;
    const available = capacity.availableBytes;
    const shortfall = (BigInt(required) - BigInt(available)).toString();
    super(
      `Insufficient conversion capacity: required additional ${required} bytes; available ${available} bytes; shortfall ${shortfall} bytes. ` +
        "The estimate is exact 8x input plus a 256 MiB reserve and is not a reservation.",
    );
    this.name = "InsufficientConversionCapacityError";
    this.capacity = Object.freeze({ ...capacity });
  }
}

export function assertConversionCapacity(capacity: ConversionCapacityDetails): void {
  if (!capacity.sufficient) throw new InsufficientConversionCapacityError(capacity);
}
