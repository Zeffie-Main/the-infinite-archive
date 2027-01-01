import { describe, expect, it } from "vitest";
import {
  managedBackupStorageCategorySchema,
  managedBackupStorageObservationSchema,
  managedBackupStorageResultSchema,
  managedBackupStorageScope,
  managedBackupStorageStatusSchema,
} from "./managed-backup-storage.js";

const category = { containers: 1, files: 2, directories: 3, bytes: 4 };
const result = {
  scope: managedBackupStorageScope,
  enrolled: true,
  observedAt: "2026-10-21T12:00:00.000Z",
  snapshotKey: "a".repeat(64),
  currentPinId: "pin-1",
  retirementPending: false,
  interrupted: false,
  currentVerifiedAt: "2026-10-21T11:00:00.000Z",
  categories: {
    currentRecovery: category,
    pendingRetirement: category,
    interruptedCandidates: category,
    managedMetadata: category,
  },
};

describe("managed backup storage report", () => {
  it("accepts the strict bounded report shape", () => {
    expect(managedBackupStorageResultSchema.parse(result)).toEqual(result);
    expect(
      managedBackupStorageResultSchema.parse({
        ...result,
        enrolled: false,
        currentPinId: null,
        currentVerifiedAt: null,
        categories: {
          currentRecovery: { containers: 0, files: 0, directories: 0, bytes: 0 },
          pendingRetirement: { containers: 0, files: 0, directories: 0, bytes: 0 },
          interruptedCandidates: { containers: 0, files: 0, directories: 0, bytes: 0 },
          managedMetadata: { containers: 0, files: 0, directories: 0, bytes: 0 },
        },
      }),
    ).toMatchObject({ enrolled: false, currentPinId: null, currentVerifiedAt: null });
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])("refuses unsafe category count %s", (value) => {
    expect(
      managedBackupStorageCategorySchema.safeParse({ containers: value, files: 0, directories: 0, bytes: 0 }).success,
    ).toBe(false);
    expect(
      managedBackupStorageCategorySchema.safeParse({ containers: 0, files: 0, directories: 0, bytes: value }).success,
    ).toBe(false);
  });

  it("accepts app disk use as bounded bytes or explicit unknown", () => {
    const diskUse = {
      driveFreeBytes: 1024,
      kinds: { userStore: 1, catalog: 2, media: null, rules: 0, backups: 4, other: null },
    };
    expect(managedBackupStorageResultSchema.parse({ ...result, diskUse })).toMatchObject({ diskUse });
    expect(
      managedBackupStorageResultSchema.safeParse({
        ...result,
        diskUse: { ...diskUse, kinds: { ...diskUse.kinds, media: -1 } },
      }).success,
    ).toBe(false);
    expect(
      managedBackupStorageResultSchema.safeParse({
        ...result,
        diskUse: { ...diskUse, kinds: { ...diskUse.kinds, extra: 0 } },
      }).success,
    ).toBe(false);
    expect(
      managedBackupStorageResultSchema.safeParse({ ...result, diskUse: { ...diskUse, driveFreeBytes: 0.5 } }).success,
    ).toBe(false);
  });

  it("refuses an unknown field at every strict layer", () => {
    expect(managedBackupStorageResultSchema.safeParse({ ...result, extra: true }).success).toBe(false);
    expect(
      managedBackupStorageResultSchema.safeParse({
        ...result,
        categories: { ...result.categories, extra: category },
      }).success,
    ).toBe(false);
    expect(
      managedBackupStorageResultSchema.safeParse({
        ...result,
        categories: { ...result.categories, currentRecovery: { ...category, extra: 1 } },
      }).success,
    ).toBe(false);
  });

  it("refuses an unknown scope, malformed snapshot key or non-ISO observation", () => {
    expect(managedBackupStorageResultSchema.safeParse({ ...result, scope: "all-files" }).success).toBe(false);
    expect(managedBackupStorageResultSchema.safeParse({ ...result, snapshotKey: "A".repeat(64) }).success).toBe(false);
    expect(managedBackupStorageResultSchema.safeParse({ ...result, snapshotKey: "a".repeat(63) }).success).toBe(false);
    expect(managedBackupStorageResultSchema.safeParse({ ...result, observedAt: "2026-10-21" }).success).toBe(false);
    expect(managedBackupStorageResultSchema.safeParse({ ...result, currentPinId: "" }).success).toBe(false);
  });

  it("accepts the strict idle/running/terminal observation states", () => {
    const jobId = "3b40bfef-58e2-4b47-9ee2-95224762f27d";
    const observations = [
      { state: "idle" },
      { state: "running", jobId, startedAt: "2026-10-21T12:00:00.000Z", cancelRequested: false },
      { state: "running", jobId, startedAt: "2026-10-21T12:00:00.000Z", cancelRequested: true },
      { state: "succeeded", result, completedAt: "2026-10-21T12:01:00.000Z" },
      { state: "failed", error: "Storage observation failed", completedAt: "2026-10-21T12:01:00.000Z" },
      { state: "cancelled", completedAt: "2026-10-21T12:01:00.000Z" },
    ];
    expect(observations.map((value) => managedBackupStorageObservationSchema.parse(value))).toEqual(observations);
  });

  it("binds unsupported status to an honest reason and an idle observation only", () => {
    const unsupported = {
      supported: false,
      reason: "Managed backup storage is not configured for this installation",
      observation: { state: "idle" },
    };
    expect(managedBackupStorageStatusSchema.parse(unsupported)).toEqual(unsupported);
    expect(managedBackupStorageStatusSchema.parse({ supported: true, observation: { state: "idle" } })).toEqual({
      supported: true,
      observation: { state: "idle" },
    });
    expect(
      managedBackupStorageStatusSchema.safeParse({
        ...unsupported,
        observation: {
          state: "running",
          jobId: "3b40bfef-58e2-4b47-9ee2-95224762f27d",
          startedAt: "2026-10-21T12:00:00.000Z",
          cancelRequested: false,
        },
      }).success,
    ).toBe(false);
    expect(managedBackupStorageStatusSchema.safeParse({ ...unsupported, reason: "" }).success).toBe(false);
    expect(
      managedBackupStorageStatusSchema.safeParse({ supported: true, observation: { state: "idle" }, reason: "extra" })
        .success,
    ).toBe(false);
  });

  it("refuses malformed running, result and failure fields", () => {
    const running = {
      state: "running",
      jobId: "3b40bfef-58e2-4b47-9ee2-95224762f27d",
      startedAt: "2026-10-21T12:00:00.000Z",
      cancelRequested: false,
    };
    expect(managedBackupStorageObservationSchema.safeParse({ ...running, jobId: "not-a-uuid" }).success).toBe(false);
    expect(managedBackupStorageObservationSchema.safeParse({ ...running, cancelRequested: undefined }).success).toBe(
      false,
    );
    expect(managedBackupStorageObservationSchema.safeParse({ ...running, startedAt: "2026-10-21" }).success).toBe(
      false,
    );
    expect(managedBackupStorageObservationSchema.safeParse({ ...running, state: "succeeded" }).success).toBe(false);
    expect(
      managedBackupStorageObservationSchema.safeParse({
        state: "succeeded",
        result: { ...result, observedAt: "2026-10-21" },
        completedAt: "2026-10-21T12:01:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      managedBackupStorageObservationSchema.safeParse({
        state: "failed",
        error: "x".repeat(501),
        completedAt: "2026-10-21T12:01:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      managedBackupStorageObservationSchema.safeParse({
        state: "cancelled",
        completedAt: "2026-10-21T12:01:00.000Z",
        result,
      }).success,
    ).toBe(false);
  });
});
