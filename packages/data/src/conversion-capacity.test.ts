import { describe, expect, it } from "vitest";
import {
  assertConversionCapacity,
  conversionCapacityDetails,
  conversionCapacityDetailsSchema,
  conversionCapacityEstimate,
  conversionRequiredAdditionalBytes,
  InsufficientConversionCapacityError,
} from "./conversion-capacity.js";

const reserve = 256n * 1024n * 1024n;
const requiredFor = (sourceBytes: number) => BigInt(sourceBytes) * 8n + reserve;

describe("conversion capacity arithmetic", () => {
  it("keeps exact 8x input plus 256 MiB at and around the boundary", () => {
    const sourceBytes = 12_345;
    const required = requiredFor(sourceBytes);
    expect(conversionRequiredAdditionalBytes(sourceBytes)).toBe(required);

    const below = conversionCapacityDetails(sourceBytes, required - 1n);
    expect(below).toEqual({
      availableBytes: String(required - 1n),
      requiredAdditionalBytes: String(required),
      sourceBytes,
      estimate: conversionCapacityEstimate,
      sufficient: false,
    });
    expect(conversionCapacityDetails(sourceBytes, required).sufficient).toBe(true);
    expect(conversionCapacityDetails(sourceBytes, required + 1n).sufficient).toBe(true);
  });

  it("handles zero input with only the fixed reserve", () => {
    expect(requiredFor(0)).toBe(reserve);
    expect(conversionCapacityDetails(0, 0n)).toMatchObject({
      availableBytes: "0",
      requiredAdditionalBytes: String(reserve),
      sourceBytes: 0,
      sufficient: false,
    });
    expect(conversionCapacityDetails(0, reserve - 1n).sufficient).toBe(false);
    expect(conversionCapacityDetails(0, reserve).sufficient).toBe(true);
  });

  it("keeps large safe source sizes exact", () => {
    const sourceBytes = Number.MAX_SAFE_INTEGER;
    const required = requiredFor(sourceBytes);
    expect(conversionCapacityDetails(sourceBytes, required).requiredAdditionalBytes).toBe(String(required));
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1" as unknown as number])(
    "rejects bad source bytes %s",
    (sourceBytes) => {
      expect(() => conversionCapacityDetails(sourceBytes, 0n)).toThrow(RangeError);
      expect(() => conversionRequiredAdditionalBytes(sourceBytes)).toThrow(RangeError);
    },
  );

  it("rejects negative available bytes", () => {
    expect(() => conversionCapacityDetails(0, -1n)).toThrow(RangeError);
  });

  it("throws a typed actionable refusal carrying the measured details", () => {
    const capacity = conversionCapacityDetails(1, 0n);
    let failure: unknown;
    try {
      assertConversionCapacity(capacity);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(InsufficientConversionCapacityError);
    const typed = failure as InsufficientConversionCapacityError;
    expect(typed.code).toBe("insufficient-conversion-capacity");
    expect(typed.capacity).toEqual(capacity);
    expect(Object.isFrozen(typed.capacity)).toBe(true);
    expect(typed.message).toContain(String(capacity.requiredAdditionalBytes));
    expect(typed.message).toContain(String(capacity.availableBytes));
    expect(typed.message).toContain("not a reservation");
    expect(() => assertConversionCapacity(conversionCapacityDetails(1, requiredFor(1)))).not.toThrow();
  });
});

describe("conversion capacity boundary schema", () => {
  const valid = conversionCapacityDetails(10, requiredFor(10));

  it("accepts the exact measured shape", () => {
    expect(conversionCapacityDetailsSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    { ...valid, availableBytes: "01" },
    { ...valid, availableBytes: "-1" },
    { ...valid, availableBytes: "1.0" },
    { ...valid, availableBytes: "9".repeat(41) },
    { ...valid, requiredAdditionalBytes: String(requiredFor(10) + 1n) },
    { ...valid, sufficient: !valid.sufficient },
    { ...valid, sourceBytes: 10.5 },
    { ...valid, extra: true },
  ])("rejects noncanonical or inconsistent metadata %#", (candidate) => {
    expect(conversionCapacityDetailsSchema.safeParse(candidate).success).toBe(false);
  });
});
