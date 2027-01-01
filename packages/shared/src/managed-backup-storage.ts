// Provider- and persistence-independent observed storage report for managed
// recovery. This contract carries only bounded counts and identities, never
// cleanup authority, payload paths or fresh verification claims.
import { z } from "zod";
import { timestampSchema, uuidSchema } from "./values.js";

export const managedBackupStorageScope = "managed-recovery-only" as const;

const safeCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const managedBackupStorageCategorySchema = z.strictObject({
  containers: safeCountSchema,
  files: safeCountSchema,
  directories: safeCountSchema,
  bytes: safeCountSchema,
});

// App-owned folders reported beside the managed recovery categories. A null
// measurement is unknown (missing, unreadable or not measurable), never zero.
export const appStorageDiskUseSchema = z.strictObject({
  driveFreeBytes: safeCountSchema.nullable(),
  kinds: z.strictObject({
    userStore: safeCountSchema.nullable(),
    catalog: safeCountSchema.nullable(),
    media: safeCountSchema.nullable(),
    rules: safeCountSchema.nullable(),
    backups: safeCountSchema.nullable(),
    other: safeCountSchema.nullable(),
  }),
});
export type AppStorageDiskUse = z.infer<typeof appStorageDiskUseSchema>;

export const managedBackupStorageResultSchema = z.strictObject({
  scope: z.literal(managedBackupStorageScope),
  enrolled: z.boolean(),
  observedAt: timestampSchema,
  snapshotKey: z.string().regex(/^[a-f0-9]{64}$/u),
  currentPinId: z.string().min(1).nullable(),
  retirementPending: z.boolean(),
  interrupted: z.boolean(),
  currentVerifiedAt: z.string().min(1).nullable(),
  categories: z.strictObject({
    currentRecovery: managedBackupStorageCategorySchema,
    pendingRetirement: managedBackupStorageCategorySchema,
    interruptedCandidates: managedBackupStorageCategorySchema,
    managedMetadata: managedBackupStorageCategorySchema,
  }),
  // Absent only for a caller that has no trusted app-storage layout.
  diskUse: appStorageDiskUseSchema.optional(),
});

export type ManagedBackupStorageCategory = z.infer<typeof managedBackupStorageCategorySchema>;
export type ManagedBackupStorageResult = z.infer<typeof managedBackupStorageResultSchema>;

// Process-local job state for the read-only observer. A running job carries no
// result; every terminal state stops reporting the previous observation. The
// only durable storage claim remains the historical pin evidence in `result`.
const managedBackupStorageIdleObservationSchema = z.strictObject({
  state: z.literal("idle"),
});

export const managedBackupStorageObservationSchema = z.discriminatedUnion("state", [
  managedBackupStorageIdleObservationSchema,
  z.strictObject({
    state: z.literal("running"),
    jobId: uuidSchema,
    startedAt: timestampSchema,
    cancelRequested: z.boolean(),
  }),
  z.strictObject({
    state: z.literal("succeeded"),
    result: managedBackupStorageResultSchema,
    completedAt: timestampSchema,
  }),
  z.strictObject({
    state: z.literal("failed"),
    error: z.string().trim().min(1).max(500),
    completedAt: timestampSchema,
  }),
  z.strictObject({
    state: z.literal("cancelled"),
    completedAt: timestampSchema,
  }),
]);

export const managedBackupStorageStatusSchema = z.discriminatedUnion("supported", [
  z.strictObject({
    supported: z.literal(false),
    reason: z.string().trim().min(1).max(500),
    observation: managedBackupStorageIdleObservationSchema,
  }),
  z.strictObject({
    supported: z.literal(true),
    observation: managedBackupStorageObservationSchema,
  }),
]);

export type ManagedBackupStorageObservation = z.infer<typeof managedBackupStorageObservationSchema>;
export type ManagedBackupStorageStatus = z.infer<typeof managedBackupStorageStatusSchema>;
