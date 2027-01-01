import { describe, expect, it } from "vitest";
import { backupCapacitySchema, backupDestinationReviewResponseSchema } from "./wire.js";

const capacity = { availableBytes: "268435464", requiredAdditionalBytes: "268435464", sourceBytes: 1, estimate: "8x-input-plus-256MiB-not-a-reservation", sufficient: true };
describe("backup review wire boundaries", () => {
  it("retains exact byte counts and refuses inconsistent capacity claims", () => {
    expect(backupCapacitySchema.parse(capacity)).toEqual(capacity);
    expect(backupCapacitySchema.safeParse({ ...capacity, sufficient: false }).success).toBe(false);
    expect(backupCapacitySchema.safeParse({ ...capacity, requiredAdditionalBytes: "1" }).success).toBe(false);
  });
  it.each(["-1", "01", "NaN", "1e9", "9".repeat(41)])("refuses malformed byte text %s without throwing", availableBytes => {
    expect(backupCapacitySchema.safeParse({ ...capacity, availableBytes }).success).toBe(false);
  });
  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("refuses invalid source-byte value %s", sourceBytes => {
    expect(backupCapacitySchema.safeParse({ ...capacity, sourceBytes }).success).toBe(false);
  });
  it("requires a bounded identified expiring review and does not accept extra authority fields", () => {
    const review = { reviewId: "2b64c12a-8644-42b1-9644-ebce0485db34", directory: "D:\\Archive Backups", capacity, expiresAt: "2026-10-17T01:00:00.000Z" };
    expect(backupDestinationReviewResponseSchema.parse(review)).toEqual(review);
    expect(backupDestinationReviewResponseSchema.safeParse({ ...review, skipValidation: true }).success).toBe(false);
    expect(backupDestinationReviewResponseSchema.safeParse({ ...review, expiresAt: "later" }).success).toBe(false);
  });
});
