// Internal managed-backup protocol. Trusted Core adapters create/verify bundles;
// this coordinator owns native retirement and durable outside-Trash SAFE custody.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { prepareArtifactDeletionAccess } from "../../../scripts/artifact-delete-access.mjs";
import { sha256File } from "../src/backup.js";
import { PRICE_HISTORY_FILENAME } from "../src/price-history.js";
import {
  type ExactRemovalOutcome,
  removeExactManagedBackupMembers,
} from "./catalog-managed-backup-remove-exact.js";

export const managedBackupSelectionFormat = "mtg-tool-application-selection-v1" as const;
export const managedBackupOwnerFormat = "mtg-tool-managed-backup-owner-v1" as const;
export const managedBackupStateFormat = "mtg-tool-managed-backup-state-v1" as const;
export const managedBackupJournalFormat = "mtg-tool-managed-backup-journal-v1" as const;
export const managedBackupOperationFormat = "mtg-tool-managed-backup-operation-v1" as const;
export const managedQuarantineReceiptFormat = "mtg-tool-managed-quarantine-receipt-v1" as const;
const managedContainerPrefix = "managed-backup-";
/** One shared content-addressed component file per hash, beside the managed container folders. */
export const managedSharedComponentsDirectory = "managed-components";
export const managedBackupFileNames = { owner: "owner.json", lock: "operation.sqlite", state: "state.json", journal: "journal.json", operation: ".managed-operation.json", bundle: "bundle" } as const;
export const managedBundleMembers = ["backup.json", "components", "user.sqlite"] as const;
const shaSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const identitySchema = z.strictObject({ dev: z.string().regex(/^\d+$/u), ino: z.string().regex(/^\d+$/u), birthtimeNs: z.string().regex(/^\d+$/u) });
const pinSchema = z.strictObject({
  pinId: z.string().min(1), selectionPath: z.string().min(1), selectionSha256: shaSchema, destinationDirectory: z.string().min(1),
  destinationIdentity: identitySchema, containerPath: z.string().min(1), bundlePath: z.string().min(1), containerIdentity: identitySchema,
  bundleSha256: shaSchema, manifestSha256: shaSchema, verificationId: z.string().min(1), verifiedAt: z.string().min(1),
});
export const managedRemovalIntentFormat = "mtg-tool-managed-backup-removal-intent-v1" as const;
const removalMemberLimit = 10_000;
const removalMemberSchema = z.strictObject({
  relativePath: z.string().min(1),
  type: z.enum(["file", "directory"]),
  identity: identitySchema,
  size: z.string().regex(/^\d+$/u).optional(),
  sha256: shaSchema.optional(),
});
const removalIntentSchema = z.strictObject({
  format: z.literal(managedRemovalIntentFormat), version: z.literal(1), recordSha256: shaSchema,
  markerId: z.string().min(1), ownerRootIdentity: identitySchema,
  selectionPath: z.string().min(1), selectionSha256: shaSchema,
  predecessorPin: pinSchema, successorPin: pinSchema,
  rootPath: z.string().min(1), rootIdentity: identitySchema,
  manifestSha256: shaSchema, members: z.array(removalMemberSchema).min(1).max(removalMemberLimit),
  createdAt: z.string().min(1),
});
const removalOutcomeSchema = z.strictObject({
  relativePath: z.string().min(1), type: z.enum(["file", "directory"]), status: z.enum(["removed", "absent"]),
});
const removalProgressSchema = z.strictObject({
  intentPath: z.string().min(1), intentSha256: shaSchema,
  attemptedAt: z.string().min(1).nullable(),
  refusal: z.strictObject({ relativePath: z.string().min(1), reason: z.string().min(1), detail: z.string().max(500) }).nullable(),
  outcomes: z.array(removalOutcomeSchema).max(removalMemberLimit),
});
const pendingSchema = z.strictObject({
  predecessor: pinSchema, reason: z.string().min(1), noticedAt: z.string().min(1),
  // Present only for the Phase 4 in-place successor path. Absence is legacy
  // custody/Trash recognition; null means the durable intent is not written yet.
  removal: z.strictObject({ intentSha256: shaSchema.nullable() }).optional(),
});
const stateSchema = z.strictObject({ format: z.literal(managedBackupStateFormat), version: z.literal(1), markerId: z.string().min(1), rootIdentity: identitySchema, current: pinSchema.nullable(), pendingRetirement: pendingSchema.nullable() });
const ownerSchema = z.strictObject({ format: z.literal(managedBackupOwnerFormat), version: z.literal(1), markerId: z.string().min(1), selectionFormat: z.literal(managedBackupSelectionFormat), selectionPath: z.string().min(1), stateDirectory: z.string().min(1), rootIdentity: identitySchema });
const journalReceiptSchema = z.strictObject({ receiptPath: z.string().min(1), receiptSha256: shaSchema, file: z.lazy(() => retirementCustodySchema) });
const stages = ["creating", "created", "verified", "publishing", "pinned", "quarantine-pending", "complete", "failed"] as const;
const journalStageSchema = z.enum(stages);
const journalSchema = z.strictObject({
  format: z.literal(managedBackupJournalFormat), version: z.literal(1), markerId: z.string().min(1), operationId: z.string().min(1), selectionPath: z.string().min(1),
  selectionSha256: shaSchema, destinationDirectory: z.string().min(1), containerPath: z.string().min(1), containerIdentity: identitySchema, bundlePath: z.string().min(1),
  predecessorPinId: z.string().nullable(), stage: journalStageSchema, notice: z.string().nullable(), receipt: journalReceiptSchema.nullable(),
  retirement: z.lazy(() => retirementPointerSchema).nullable().default(null),
  removal: removalProgressSchema.nullable().default(null), updatedAt: z.string().min(1),
});
const operationSchema = z.strictObject({
  format: z.literal(managedBackupOperationFormat), version: z.literal(1), operationId: z.string().min(1), selectionPath: z.string().min(1), selectionSha256: shaSchema,
  containerPath: z.string().min(1), containerIdentity: identitySchema, bundlePath: z.string().min(1), owned: z.literal(true), createdAt: z.string().min(1),
});
const contextSchema = z.strictObject({
  enrollment: z.literal("managed-selection"),
  selection: z.strictObject({ format: z.literal(managedBackupSelectionFormat), path: z.string().min(1), sha256: shaSchema }),
  stateDirectory: z.string().min(1), destinationDirectory: z.string().min(1), quarantineRoot: z.string().min(1),
  protectedFiles: z.array(z.strictObject({ path: z.string().min(1), sha256: shaSchema, role: z.enum(["source", "config"]) })).min(1),
});

export const managedRetirementIntentFormat = "mtg-tool-managed-retirement-intent-v2" as const;
export const managedRetirementCustodyFormat = "mtg-tool-managed-retirement-custody-v2" as const;
const retirementDirectoryName = "custody";
const retirementTargetIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const retirementNativeProofSchema = z.strictObject({
  platform: z.literal("win32"), deleteAccessVerified: z.literal(true),
  members: z.number().int().positive(), files: z.number().int().nonnegative(),
  directories: z.number().int().nonnegative(), bytes: z.number().int().nonnegative(), checkedAt: z.string().min(1),
  treeSha256: shaSchema,
});
const retirementIntentSchema = z.strictObject({
  format: z.literal(managedRetirementIntentFormat), version: z.literal(1), recordSha256: shaSchema,
  markerId: z.string().min(1), ownerRootIdentity: identitySchema, selectionPath: z.string().min(1), selectionSha256: shaSchema,
  targetKind: z.enum(["predecessor", "candidate"]), targetId: retirementTargetIdSchema,
  sourcePath: z.string().min(1), sourceIdentity: identitySchema, destinationPath: z.string().min(1),
  quarantineRoot: z.string().min(1), quarantineRootIdentity: identitySchema,
  bundleSha256: shaSchema.nullable(), manifestSha256: shaSchema.nullable(),
  nativeProof: retirementNativeProofSchema, successorPinId: z.string().min(1).nullable(), createdAt: z.string().min(1),
});
const retirementCustodySchema = z.strictObject({
  format: z.literal(managedRetirementCustodyFormat), version: z.literal(1), recordSha256: shaSchema,
  markerId: z.string().min(1), ownerRootIdentity: identitySchema, selectionPath: z.string().min(1), selectionSha256: shaSchema,
  targetKind: z.enum(["predecessor", "candidate"]), targetId: retirementTargetIdSchema,
  sourcePath: z.string().min(1), sourceIdentity: identitySchema, destinationPath: z.string().min(1),
  // Absent only when destinationAbsentAtCommit records an authorized move whose source is gone and whose
  // Trash payload is gone; no destination identity could be read (the move itself is not proven).
  destinationIdentity: identitySchema.nullable().optional(),
  quarantineRoot: z.string().min(1), quarantineRootIdentity: identitySchema,
  bundleSha256: shaSchema.nullable(), manifestSha256: shaSchema.nullable(), nativeProof: retirementNativeProofSchema,
  successorPinId: z.string().min(1).nullable(), intentSha256: shaSchema,
  decision: z.literal("SAFE TO DELETE"), verified: z.literal(true), committedAt: z.string().min(1),
  destinationAbsentAtCommit: z.literal(true).optional(),
});
export type ManagedRetirementTargetKind = "predecessor" | "candidate";
export type ManagedNativeProof = z.infer<typeof retirementNativeProofSchema>;
export type ManagedRetirementIntent = z.infer<typeof retirementIntentSchema>;
export type ManagedRetirementCustody = z.infer<typeof retirementCustodySchema>;
export interface ManagedRetirementBinding {
  markerId: string; ownerRootIdentity: ManagedFileIdentity; selectionPath: string; selectionSha256: string;
  targetKind: ManagedRetirementTargetKind; targetId: string; sourcePath: string; sourceIdentity: ManagedFileIdentity;
  destinationPath: string; quarantineRoot: string; quarantineRootIdentity: ManagedFileIdentity;
  bundleSha256: string | null; manifestSha256: string | null; successorPinId: string | null;
}
const retirementBindingSchema = retirementIntentSchema.omit({ format: true, version: true, recordSha256: true, nativeProof: true, createdAt: true });
const retirementPointerSchema = z.strictObject({ binding: retirementBindingSchema, intentSha256: shaSchema });
export interface ManagedRetirementPaths {
  key: string; directory: string; intentPath: string; custodyPath: string; destinationPath: string;
}

function canonicalRetirementRecord(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalRetirementRecord).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalRetirementRecord((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function retirementRecordHash(value: Record<string, unknown>): string {
  const { recordSha256: _recordSha256, ...base } = value;
  return createHash("sha256").update(canonicalRetirementRecord(base)).digest("hex");
}
const removalDirectoryName = "removal";
/** Stable manifest hash; member order is normalized, never caller-dependent. */
export function removalManifestHash(members: ManagedRemovalMember[]): string {
  const normalized = [...members]
    .map((member) => ({
      relativePath: member.relativePath.replaceAll("/", "\\"),
      type: member.type,
      identity: member.identity,
      ...(member.type === "file" ? { size: member.size, sha256: member.sha256 } : {}),
    }))
    .sort((left, right) => (left.relativePath.toLowerCase() < right.relativePath.toLowerCase() ? -1
      : left.relativePath.toLowerCase() > right.relativePath.toLowerCase() ? 1 : 0));
  return createHash("sha256").update(canonicalRetirementRecord(normalized)).digest("hex");
}
export function managedRemovalIntentPaths(stateDirectoryValue: string, targetId: string): { directory: string; intentPath: string } {
  const parsed = retirementTargetIdSchema.safeParse(targetId);
  if (!parsed.success) fail("invalid-context", "Removal target must be a canonical UUID");
  const stateDirectory = localPath(stateDirectoryValue);
  const directory = join(stateDirectory, removalDirectoryName);
  return { directory, intentPath: join(directory, `predecessor-${parsed.data.toLowerCase()}.intent.json`) };
}
function assertRemovalMembers(members: ManagedRemovalMember[]): void {
  if (members.length === 0 || members.length > removalMemberLimit) fail("state-mismatch", "Removal manifest is empty or unbounded");
  const seen = new Set<string>();
  for (const member of members) {
    const path = member.relativePath.replaceAll("/", "\\");
    if (!path || path.startsWith("\\") || isAbsolute(path) || path.includes(":"))
      fail("state-mismatch", `Removal manifest path is not relative: ${member.relativePath}`);
    for (const segment of path.split("\\"))
      if (!segment || segment === "." || segment === ".." || /[. ]$/u.test(segment))
        fail("state-mismatch", `Removal manifest path is not canonical: ${member.relativePath}`);
    const key = path.toLowerCase();
    if (seen.has(key)) fail("state-mismatch", `Removal manifest path is duplicated: ${member.relativePath}`);
    seen.add(key);
    if (member.type === "file") {
      if (!member.size || !/^\d+$/u.test(member.size) || !member.sha256)
        fail("state-mismatch", `Removal manifest file lacks exact content: ${member.relativePath}`);
    } else if (member.size !== undefined || member.sha256 !== undefined) {
      fail("state-mismatch", `Removal manifest directory carries file content: ${member.relativePath}`);
    }
  }
}
function assertRemovalBinding(record: ManagedRemovalIntent, expected: ManagedRemovalBinding): void {
  if (record.markerId !== expected.markerId || !sameIdentity(record.ownerRootIdentity, expected.ownerRootIdentity) ||
      !equalPath(record.selectionPath, expected.selectionPath) || record.selectionSha256 !== expected.selectionSha256 ||
      canonicalRetirementRecord(record.predecessorPin) !== canonicalRetirementRecord(expected.predecessorPin) ||
      canonicalRetirementRecord(record.successorPin) !== canonicalRetirementRecord(expected.successorPin) ||
      !equalPath(record.rootPath, expected.rootPath) || !sameIdentity(record.rootIdentity, expected.rootIdentity) ||
      record.manifestSha256 !== removalManifestHash(record.members) ||
      canonicalRetirementRecord(record.members) !== canonicalRetirementRecord(expected.members))
    fail("state-mismatch", "Removal intent does not match the exact persistent operation");
  assertRemovalMembers(record.members);
}
async function ensureRemovalDirectory(directory: string): Promise<void> {
  if (!(await exists(directory))) {
    await plainPath(dirname(directory), "directory");
    try { await mkdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await plainPath(directory, "directory");
}
async function readRemovalIntent(path: string): Promise<{ intent: ManagedRemovalIntent; sha256: string }> {
  const value = await readJson(path, removalIntentSchema);
  if (!value || retirementRecordHash(value as unknown as Record<string, unknown>) !== value.recordSha256)
    fail("state-mismatch", `Invalid removal intent: ${path}`);
  assertRemovalMembers(value.members);
  if (value.manifestSha256 !== removalManifestHash(value.members))
    fail("state-mismatch", "Removal manifest hash does not match its members");
  return { intent: value, sha256: await sha256File(path) };
}
export async function writeManagedRemovalIntent(
  stateDirectory: string, expected: ManagedRemovalBinding,
): Promise<{ intent: ManagedRemovalIntent; intentPath: string; intentSha256: string }> {
  const paths = managedRemovalIntentPaths(stateDirectory, expected.predecessorPin.pinId);
  assertRemovalMembers(expected.members);
  if (await exists(paths.intentPath)) return await verifyManagedRemovalIntent(stateDirectory, expected);
  const base = {
    format: managedRemovalIntentFormat, version: 1, markerId: expected.markerId,
    ownerRootIdentity: expected.ownerRootIdentity, selectionPath: expected.selectionPath, selectionSha256: expected.selectionSha256,
    predecessorPin: expected.predecessorPin, successorPin: expected.successorPin,
    rootPath: expected.rootPath, rootIdentity: expected.rootIdentity,
    manifestSha256: removalManifestHash(expected.members), members: expected.members,
    createdAt: new Date().toISOString(),
  };
  const intent = removalIntentSchema.parse({ ...base, recordSha256: retirementRecordHash(base) });
  await ensureRemovalDirectory(paths.directory);
  try { await writeExclusive(paths.intentPath, intent); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return await verifyManagedRemovalIntent(stateDirectory, expected);
  }
  return { intent, intentPath: paths.intentPath, intentSha256: await sha256File(paths.intentPath) };
}
export async function verifyManagedRemovalIntent(
  stateDirectory: string, expected: ManagedRemovalBinding,
): Promise<{ intent: ManagedRemovalIntent; intentPath: string; intentSha256: string }> {
  const paths = managedRemovalIntentPaths(stateDirectory, expected.predecessorPin.pinId);
  const { intent, sha256 } = await readRemovalIntent(paths.intentPath);
  assertRemovalBinding(intent, expected);
  return { intent, intentPath: paths.intentPath, intentSha256: sha256 };
}
export function managedRetirementPaths(stateDirectoryValue: string, quarantineRootValue: string, targetKind: ManagedRetirementTargetKind, targetId: string): ManagedRetirementPaths {
  if (targetKind !== "predecessor" && targetKind !== "candidate") fail("invalid-context", "Unknown retirement target kind");
  const parsed = retirementTargetIdSchema.safeParse(targetId);
  if (!parsed.success) fail("invalid-context", "Retirement target must be a canonical UUID");
  const stateDirectory = localPath(stateDirectoryValue), quarantineRoot = localPath(quarantineRootValue);
  const key = `${targetKind}-${parsed.data.toLowerCase()}`, directory = join(stateDirectory, retirementDirectoryName);
  return {
    key, directory, intentPath: join(directory, `${key}.intent.json`), custodyPath: join(directory, `${key}.custody.json`),
    destinationPath: join(quarantineRoot, `managed-retired-${key}`),
  };
}
function assertRetirementBinding(record: ManagedRetirementIntent | ManagedRetirementCustody, expected: ManagedRetirementBinding): void {
  if (record.markerId !== expected.markerId || !sameIdentity(record.ownerRootIdentity, expected.ownerRootIdentity) ||
      !equalPath(record.selectionPath, expected.selectionPath) || record.selectionSha256 !== expected.selectionSha256 ||
      record.targetKind !== expected.targetKind || record.targetId.toLowerCase() !== expected.targetId.toLowerCase() ||
      !equalPath(record.sourcePath, expected.sourcePath) || !sameIdentity(record.sourceIdentity, expected.sourceIdentity) ||
      !equalPath(record.destinationPath, expected.destinationPath) || !equalPath(record.quarantineRoot, expected.quarantineRoot) ||
      record.bundleSha256 !== expected.bundleSha256 ||
      record.manifestSha256 !== expected.manifestSha256 || record.successorPinId !== expected.successorPinId)
    fail("state-mismatch", "Retirement metadata does not match the exact persisted operation");
}
async function ensureRetirementDirectory(paths: ManagedRetirementPaths): Promise<void> {
  if (!(await exists(paths.directory))) {
    await plainPath(dirname(paths.directory), "directory");
    try { await mkdir(paths.directory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await plainPath(paths.directory, "directory");
}
async function readRetirementRecord<T extends { recordSha256: string }>(path: string, schema: z.ZodType<T>): Promise<{ value: T; sha256: string }> {
  const value = await readJson(path, schema);
  if (!value || retirementRecordHash(value as unknown as Record<string, unknown>) !== value.recordSha256)
    fail("state-mismatch", `Invalid retirement metadata: ${path}`);
  return { value, sha256: await sha256File(path) };
}
async function writeImmutableRetirementRecord(path: string, value: unknown): Promise<string> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (await exists(path)) {
    await plainPath(path, "file");
    if ((await readFile(path, "utf8")) !== serialized) fail("state-mismatch", `Existing retirement metadata differs: ${path}`);
  } else {
    // The coordinator holds operation.sqlite's exclusive transaction. Publish
    // complete, synced metadata with the same atomic writer as state/journal.
    await atomicJson(path, value);
  }
  return await sha256File(path);
}
export async function writeManagedRetirementIntent(
  stateDirectory: string, expected: ManagedRetirementBinding, nativeProof: ManagedNativeProof,
): Promise<{ intent: ManagedRetirementIntent; intentPath: string; intentSha256: string }> {
  const paths = managedRetirementPaths(stateDirectory, expected.quarantineRoot, expected.targetKind, expected.targetId);
  if (!equalPath(expected.destinationPath, paths.destinationPath)) fail("invalid-context", "Retirement destination is not the exact planned target");
  if (await exists(paths.intentPath)) return verifyManagedRetirementIntent(stateDirectory, expected);
  const proof = retirementNativeProofSchema.parse(nativeProof);
  const base = {
    format: managedRetirementIntentFormat, version: 1, markerId: expected.markerId, ownerRootIdentity: expected.ownerRootIdentity,
    selectionPath: expected.selectionPath, selectionSha256: expected.selectionSha256, targetKind: expected.targetKind,
    targetId: expected.targetId.toLowerCase(), sourcePath: expected.sourcePath, sourceIdentity: expected.sourceIdentity,
    destinationPath: expected.destinationPath, quarantineRoot: expected.quarantineRoot, quarantineRootIdentity: expected.quarantineRootIdentity,
    bundleSha256: expected.bundleSha256, manifestSha256: expected.manifestSha256, nativeProof: proof,
    successorPinId: expected.successorPinId, createdAt: new Date().toISOString(),
  };
  const intent = retirementIntentSchema.parse({ ...base, recordSha256: retirementRecordHash(base) });
  await ensureRetirementDirectory(paths);
  return { intent, intentPath: paths.intentPath, intentSha256: await writeImmutableRetirementRecord(paths.intentPath, intent) };
}
export async function verifyManagedRetirementIntent(
  stateDirectory: string, expected: ManagedRetirementBinding,
): Promise<{ intent: ManagedRetirementIntent; intentPath: string; intentSha256: string }> {
  const paths = managedRetirementPaths(stateDirectory, expected.quarantineRoot, expected.targetKind, expected.targetId);
  if (!equalPath(expected.destinationPath, paths.destinationPath)) fail("invalid-context", "Retirement destination is not the exact planned target");
  const { value, sha256 } = await readRetirementRecord(paths.intentPath, retirementIntentSchema);
  assertRetirementBinding(value, expected);
  return { intent: value, intentPath: paths.intentPath, intentSha256: sha256 };
}
export async function writeManagedRetirementCustody(
  stateDirectory: string, expected: ManagedRetirementBinding, intent: { intentPath: string; intentSha256: string },
  destinationIdentity: ManagedFileIdentity | null,
  options: { destinationAbsentAtCommit?: true } = {},
): Promise<{ custody: ManagedRetirementCustody; custodyPath: string; custodySha256: string }> {
  const paths = managedRetirementPaths(stateDirectory, expected.quarantineRoot, expected.targetKind, expected.targetId);
  if (!equalPath(expected.destinationPath, paths.destinationPath) || !equalPath(intent.intentPath, paths.intentPath))
    fail("invalid-context", "Retirement custody paths are not the exact planned target");
  if (await exists(paths.custodyPath)) return verifyManagedRetirementCustody(stateDirectory, expected, intent.intentSha256);
  if (destinationIdentity === null) {
    if (options.destinationAbsentAtCommit !== true) fail("invalid-context", "Destination absence must be recorded explicitly");
    if (await exists(expected.sourcePath)) fail("receipt-invalid", "Destination-absent custody requires the source to be gone");
    if (await exists(paths.destinationPath)) fail("receipt-invalid", "Destination-absent custody requires the destination to be absent at commit");
  } else {
    if (options.destinationAbsentAtCommit) fail("invalid-context", "Destination absence marker contradicts a read destination");
    if (!sameIdentity(destinationIdentity, expected.sourceIdentity)) fail("receipt-invalid", "Moved destination identity does not match the exact source");
  }
  const storedIntent = await readRetirementRecord(paths.intentPath, retirementIntentSchema);
  assertRetirementBinding(storedIntent.value, expected);
  if (storedIntent.sha256 !== intent.intentSha256) fail("state-mismatch", "Retirement intent changed before custody commit");
  const base = {
    format: managedRetirementCustodyFormat, version: 1, markerId: expected.markerId, ownerRootIdentity: expected.ownerRootIdentity,
    selectionPath: expected.selectionPath, selectionSha256: expected.selectionSha256, targetKind: expected.targetKind,
    targetId: expected.targetId.toLowerCase(), sourcePath: expected.sourcePath, sourceIdentity: expected.sourceIdentity,
    destinationPath: expected.destinationPath, destinationIdentity, quarantineRoot: expected.quarantineRoot,
    quarantineRootIdentity: expected.quarantineRootIdentity, bundleSha256: expected.bundleSha256,
    manifestSha256: expected.manifestSha256, nativeProof: storedIntent.value.nativeProof,
    successorPinId: expected.successorPinId, intentSha256: storedIntent.sha256,
    decision: "SAFE TO DELETE", verified: true, committedAt: new Date().toISOString(),
    // Honest record: SAFE follows the verified intent and source absence, never a Trash payload
    // inspection; it cannot tell a completed move from a source the user removed first.
    ...(destinationIdentity === null ? { destinationAbsentAtCommit: true as const } : {}),
  };
  const custody = retirementCustodySchema.parse({ ...base, recordSha256: retirementRecordHash(base) });
  await ensureRetirementDirectory(paths);
  return { custody, custodyPath: paths.custodyPath, custodySha256: await writeImmutableRetirementRecord(paths.custodyPath, custody) };
}
export async function verifyManagedRetirementCustody(
  stateDirectory: string, expected: ManagedRetirementBinding, intentSha256: string,
): Promise<{ custody: ManagedRetirementCustody; custodyPath: string; custodySha256: string }> {
  const paths = managedRetirementPaths(stateDirectory, expected.quarantineRoot, expected.targetKind, expected.targetId);
  if (!equalPath(expected.destinationPath, paths.destinationPath)) fail("invalid-context", "Retirement destination is not the exact planned target");
  const { value, sha256 } = await readRetirementRecord(paths.custodyPath, retirementCustodySchema);
  assertRetirementBinding(value, expected);
  if (value.destinationAbsentAtCommit) {
    if (value.destinationIdentity !== null && value.destinationIdentity !== undefined)
      fail("state-mismatch", "Destination-absent custody must not record a destination identity");
  } else if (value.destinationIdentity === null || value.destinationIdentity === undefined ||
      !sameIdentity(value.destinationIdentity, expected.sourceIdentity))
    fail("receipt-invalid", "Custody destination identity does not match the exact source");
  if (value.intentSha256 !== intentSha256) fail("state-mismatch", "Custody does not bind the persisted intent");
  const intent = await readRetirementRecord(paths.intentPath, retirementIntentSchema);
  assertRetirementBinding(intent.value, expected);
  if (intent.sha256 !== intentSha256) fail("state-mismatch", "Persisted retirement intent hash changed");
  if (canonicalRetirementRecord(intent.value.nativeProof) !== canonicalRetirementRecord(value.nativeProof))
    fail("state-mismatch", "Custody native proof does not match the persisted intent");
  return { custody: value, custodyPath: paths.custodyPath, custodySha256: sha256 };
}

export type ManagedFileIdentity = z.infer<typeof identitySchema>;
export type ManagedBackupPin = z.infer<typeof pinSchema>;
export type ManagedBackupState = z.infer<typeof stateSchema>;
export type ManagedBackupJournal = z.infer<typeof journalSchema>;
export type ManagedJournalReceipt = z.infer<typeof journalReceiptSchema>;
export type ManagedRemovalMember = z.infer<typeof removalMemberSchema>;
export type ManagedRemovalIntent = z.infer<typeof removalIntentSchema>;
export type ManagedRemovalOutcome = z.infer<typeof removalOutcomeSchema>;
export type ManagedRemovalProgress = z.infer<typeof removalProgressSchema>;
export interface ManagedRemovalBinding {
  markerId: string; ownerRootIdentity: ManagedFileIdentity;
  selectionPath: string; selectionSha256: string;
  predecessorPin: ManagedBackupPin; successorPin: ManagedBackupPin;
  rootPath: string; rootIdentity: ManagedFileIdentity;
  members: ManagedRemovalMember[];
}
export type ManagedBackupContext = z.infer<typeof contextSchema>;
export interface ManagedBundleVerification { verificationId: string; bundleSha256: string; manifestSha256: string }
const verificationProofSchema = z.strictObject({ verificationId: z.string().min(1), bundleSha256: shaSchema, manifestSha256: shaSchema });
const quarantineEnvelopeSchema = z.strictObject({
  verified: z.literal(true), decision: z.literal("SAFE TO DELETE"), sourcePath: z.string().min(1), destinationPath: z.string().min(1),
  receiptPath: z.string().min(1), receiptSha256: shaSchema, sourceAbsent: z.literal(true), destinationAbsentAtCommit: z.literal(true).optional(), targetKind: z.enum(["predecessor", "candidate"]), targetId: z.string().min(1),
});
export type ManagedQuarantineReceipt = z.infer<typeof quarantineEnvelopeSchema>;
export interface ManagedQuarantineCandidate { path: string; identity: ManagedFileIdentity; bundlePath: string; operationId: string }
export interface ManagedRetirementMove {
  targetKind: ManagedRetirementTargetKind; targetId: string; sourcePath: string; destinationPath: string;
}
export interface ManagedQuarantineCallbacks {
  /** Optional trusted rehearsal/coordination hooks; never choose paths or publish SAFE. */
  beforeRetirementMove?(input: ManagedRetirementMove): Promise<unknown>;
  afterRetirementMove?(input: ManagedRetirementMove): Promise<unknown>;
}
export interface ManagedBackupCallbacks extends ManagedQuarantineCallbacks {
  createBundle(input: { bundlePath: string; containerPath: string; operationId: string; signal?: AbortSignal }): Promise<void>;
  verifyBundle(input: { bundlePath: string; containerPath: string; operationId: string; signal?: AbortSignal }): Promise<ManagedBundleVerification>;
  /** Optional best-effort reclamation of shared components after a verified publication. */
  reclaimSharedComponents?(input: { destinationDirectory: string; currentBundlePath: string }): Promise<void>;
}
export interface ManagedBackupResult {
  status: "published"; pin: ManagedBackupPin; previousPinId: string | null;
  retirement: { status: "none" } | { status: "retired"; receipt: ManagedQuarantineReceipt; safeToDelete: true }
    | { status: "deleted" } | { status: "absent" }
    | { status: "pending"; notice: string; sourcePath: string; safeToDelete: false };
}
export interface ManagedBackupCandidateInventory { path: string; identity: ManagedFileIdentity; operationId: string; bundlePath: string; hasBundle: boolean; members: string[] }
export interface ManagedBackupInventory {
  enrolled: boolean; current: ManagedBackupPin | null; pendingRetirement: ManagedBackupState["pendingRetirement"];
  journal: ManagedBackupJournal | null; candidates: ManagedBackupCandidateInventory[];
}
const inventorySchema = z.strictObject({
  enrolled: z.boolean(), current: pinSchema.nullable(), pendingRetirement: pendingSchema.nullable(), journal: journalSchema.nullable(),
  candidates: z.array(z.strictObject({ path: z.string().min(1), identity: identitySchema, operationId: z.string().min(1),
    bundlePath: z.string().min(1), hasBundle: z.boolean(), members: z.array(z.string()) })),
});
/** Validate the result crossing an owned inventory worker boundary. */
export function parseManagedBackupInventory(value: unknown): ManagedBackupInventory {
  return inventorySchema.parse(value);
}
export type ManagedReconcileResult =
  | { status: "clean"; current: ManagedBackupPin | null }
  | { status: "retired"; current: ManagedBackupPin | null; receipt: ManagedQuarantineReceipt }
  | { status: "deleted"; current: ManagedBackupPin | null }
  | { status: "absent"; current: ManagedBackupPin | null }
  | { status: "pending"; current: ManagedBackupPin | null; notice: string; sourcePath: string };
export type ManagedBackupErrorCode = "invalid-context" | "selection-changed" | "config-changed" | "unsafe-path" | "source-overlap" | "unknown-state" | "state-mismatch" | "lock-busy" | "reconciliation-required" | "verification-mismatch" | "receipt-invalid" | "quarantine-pending" | "ownership-uncertain" | "unsupported";
export class ManagedBackupError extends Error {
  constructor(
    readonly code: ManagedBackupErrorCode,
    message: string,
    readonly notice?: string,
  ) {
    super(message);
    this.name = "ManagedBackupError";
  }
}
function fail(code: ManagedBackupErrorCode, message: string, notice?: string): never {
  throw new ManagedBackupError(code, message, notice);
}
const normalize = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
const equalPath = (left: string, right: string) => normalize(left) === normalize(right);
function localPath(path: string): string {
  if (!path || path.includes("\0") || !isAbsolute(path)) fail("invalid-context", "Managed paths must be absolute");
  const absolute = resolve(path);
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/u.test(absolute) || /^[\\/]{2}/u.test(absolute)) fail("invalid-context", "Managed paths must be local drive paths");
    for (const part of absolute.slice(3).split(/[\\/]/u).filter(Boolean))
      if (part.includes(":") || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)) fail("invalid-context", "Unsafe managed path");
  }
  return absolute;
}
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function identity(path: string): Promise<ManagedFileIdentity> {
  const info = await lstat(path, { bigint: true });
  return { dev: info.dev.toString(), ino: info.ino.toString(), birthtimeNs: info.birthtimeNs.toString() };
}
const sameIdentity = (left: ManagedFileIdentity, right: ManagedFileIdentity) =>
  left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
type Expectation = "file" | "directory" | "absent";
async function plainPath(path: string, expected: Expectation): Promise<string> {
  const absolute = localPath(path);
  const chain: string[] = [];
  for (let current = absolute; ; ) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  chain.reverse();
  for (const [index, item] of chain.entries()) {
    let info;
    try {
      info = await lstat(item, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (index === chain.length - 1 && expected === "absent") return absolute;
      fail("unsafe-path", `Missing managed path component: ${item}`);
    }
    if (info.isSymbolicLink()) fail("unsafe-path", `Linked path refused: ${item}`);
    if (index < chain.length - 1 && !info.isDirectory()) fail("unsafe-path", `Ancestor is not a directory: ${item}`);
    if (normalize(await realpath(item)) !== normalize(item)) fail("unsafe-path", `Path traverses a link: ${item}`);
  }
  const final = await lstat(absolute, { bigint: true });
  if (expected === "absent") fail("unsafe-path", `Occupied path refused: ${absolute}`);
  if (expected === "directory" && !final.isDirectory()) fail("unsafe-path", `Expected a directory: ${absolute}`);
  if (expected === "file" && (!final.isFile() || Number(final.nlink) !== 1))
    fail("unsafe-path", `Expected a single regular file: ${absolute}`);
  return absolute;
}
function contains(parent: string, child: string): boolean {
  const offset = relative(resolve(parent), resolve(child));
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
function separate(left: string, right: string, label: string): void {
  if (contains(left, right) || contains(right, left)) fail("source-overlap", `${label} overlaps a protected path`);
}
function contextOf(value: unknown): ManagedBackupContext {
  const parsed = contextSchema.safeParse(value);
  if (!parsed.success) fail("invalid-context", "Managed backup context is not an explicitly enrolled persisted selection");
  const context = parsed.data;
  const selection = localPath(context.selection.path);
  const stateDirectory = localPath(context.stateDirectory);
  const destinationDirectory = localPath(context.destinationDirectory);
  const quarantineRoot = localPath(context.quarantineRoot);
  if (!equalPath(dirname(stateDirectory), dirname(selection)))
    fail("invalid-context", "Managed state directory must be adjacent to the exact selection file");
  return {
    ...context,
    selection: { ...context.selection, path: selection },
    stateDirectory,
    destinationDirectory,
    quarantineRoot,
    protectedFiles: context.protectedFiles.map((file) => ({ ...file, path: localPath(file.path) })),
  };
}
async function assertContextFiles(context: ManagedBackupContext): Promise<void> {
  const checkSelection = async () => {
    await plainPath(context.selection.path, "file");
    if ((await sha256File(context.selection.path)) !== context.selection.sha256)
      fail("selection-changed", "Application selection changed externally", "No backup pin was advanced.");
  };
  await checkSelection();
  const seen = new Set<string>();
  for (const file of context.protectedFiles) {
    await plainPath(file.path, "file");
    if (seen.has(normalize(file.path))) fail("invalid-context", `Duplicate protected path: ${file.path}`);
    seen.add(normalize(file.path));
    if (equalPath(file.path, context.selection.path)) fail("invalid-context", "Selection file cannot also be a protected input");
    if ((await sha256File(file.path)) !== file.sha256) fail("config-changed", `Protected ${file.role} changed externally: ${file.path}`);
  }
  await checkSelection();
}
// D105: the user may delete the Trash folder at any moment, so an absent root is recreated here, after
// every overlap check, under a plain parent on the backup destination's volume. Contents are never read.
// The context's quarantineRoot is the SAFE TO DELETE child; its parent (the Trash root) is recreated too.
async function ensureQuarantineRoot(context: ManagedBackupContext): Promise<void> {
  const root = context.quarantineRoot;
  const parent = dirname(root);
  if (!(await exists(parent))) {
    await plainPath(dirname(parent), "directory");
    if ((await lstat(dirname(parent), { bigint: true })).dev !== (await lstat(context.destinationDirectory, { bigint: true })).dev)
      fail("invalid-context", "Quarantine root must share the backup destination volume");
    try { await mkdir(parent); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await plainPath(parent, "directory");
  if ((await lstat(parent, { bigint: true })).dev !== (await lstat(context.destinationDirectory, { bigint: true })).dev)
    fail("invalid-context", "Quarantine root must share the backup destination volume");
  if (!(await exists(root))) {
    try { await mkdir(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  await plainPath(root, "directory");
}
async function assertLayout(context: ManagedBackupContext, retirement = true): Promise<void> {
  await plainPath(context.destinationDirectory, "directory");
  await plainPath(dirname(context.stateDirectory), "directory");
  if (dirname(context.quarantineRoot) === context.quarantineRoot)
    fail("invalid-context", "Quarantine root cannot be a filesystem root");
  for (const file of context.protectedFiles) {
    separate(context.destinationDirectory, file.path, "Backup destination");
    separate(context.stateDirectory, file.path, "Managed state");
    separate(context.quarantineRoot, file.path, "Quarantine root");
  }
  separate(context.destinationDirectory, context.stateDirectory, "Backup destination");
  separate(context.destinationDirectory, context.selection.path, "Backup destination");
  separate(context.stateDirectory, context.selection.path, "Managed state");
  separate(context.quarantineRoot, context.destinationDirectory, "Quarantine root");
  separate(context.quarantineRoot, context.stateDirectory, "Quarantine root");
  separate(context.quarantineRoot, context.selection.path, "Quarantine root");
  if (retirement) {
    await ensureQuarantineRoot(context);
    const destinationInfo = await lstat(context.destinationDirectory, { bigint: true });
    const quarantineInfo = await lstat(context.quarantineRoot, { bigint: true });
    if (destinationInfo.dev !== quarantineInfo.dev)
      fail("invalid-context", "Quarantine root must share the backup destination volume");
  }
}
const files = managedBackupFileNames;
async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  if (!(await exists(path))) return undefined;
  await plainPath(path, "file");
  try {
    const parsed = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
    if (!parsed.success) fail("state-mismatch", `Invalid managed metadata: ${path}`);
    return parsed.data;
  } catch (error) {
    if (error instanceof ManagedBackupError) throw error;
    fail("state-mismatch", `Unreadable managed metadata: ${path}`);
  }
}
async function writeExclusive(path: string, value: unknown): Promise<void> {
  const handle = await open(path, "wx");
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
}
async function atomicJson(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx");
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
  try {
    if (await exists(path)) await plainPath(path, "file");
    await rename(temp, path);
  } catch (error) {
    // The temporary operand is this call's tiny journal/metadata write, never a payload container.
    try { await unlink(temp); } catch { /* Preserve the original failure; no payload is removed. */ }
    throw error;
  }
}
interface Locked { directory: string; db: Database.Database; owner: z.infer<typeof ownerSchema>; root: ManagedFileIdentity; state: ManagedBackupState; journal: ManagedBackupJournal | null; release(): void }
async function readOwner(context: ManagedBackupContext): Promise<z.infer<typeof ownerSchema>> {
  const owner = await readJson(join(context.stateDirectory, files.owner), ownerSchema);
  if (!owner) fail("unknown-state", "Managed state directory has no ownership marker; refusing adoption");
  if (!equalPath(owner.selectionPath, context.selection.path) || !equalPath(owner.stateDirectory, context.stateDirectory))
    fail("state-mismatch", "Managed state belongs to a different selection");
  if (!sameIdentity(await identity(context.stateDirectory), owner.rootIdentity))
    fail("state-mismatch", "Managed state root identity changed");
  return owner;
}
/**
 * The very first managed run writes its journal before it ever publishes a pin, so an
 * interrupted first run legitimately leaves a journal with no state file. Only that exact
 * shape is recoverable: no predecessor was ever published and the stage precedes publication.
 * Any other journal without state (a predecessor pin, or a stage reached only after the
 * state write) means the state was lost and stays a refusal.
 */
function isFirstRunAbandonedJournal(journal: ManagedBackupJournal): boolean {
  return journal.predecessorPinId === null && ["creating", "created", "verified", "publishing", "failed"].includes(journal.stage);
}
async function openLocked(context: ManagedBackupContext): Promise<Locked> {
  const directory = context.stateDirectory;
  if (!(await exists(directory))) {
    await plainPath(dirname(directory), "directory");
    let created = false;
    try {
      await mkdir(directory);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Only the actor whose mkdir created this exact root may publish its initial
    // owner. A root that appeared concurrently belongs to someone else until its
    // own valid owner marker is read and verified.
    if (created) {
      await writeExclusive(join(directory, files.owner), {
        format: managedBackupOwnerFormat, version: 1, markerId: randomUUID(),
        selectionFormat: managedBackupSelectionFormat, selectionPath: context.selection.path,
        stateDirectory: directory, rootIdentity: await identity(directory),
      });
    }
  }
  await plainPath(directory, "directory");
  const owner = await readOwner(context);
  const lockPath = join(directory, files.lock);
  if (await exists(lockPath)) await plainPath(lockPath, "file");
  let db: Database.Database | undefined;
  try {
    db = new Database(lockPath, { timeout: 0 });
    db.pragma("busy_timeout = 0");
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY CHECK(id=1));");
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db?.close();
    if (/SQLITE_BUSY|database is locked/iu.test(String((error as Error).message)))
      fail("lock-busy", "Managed backup operation is already active; the OS lock was not released early");
    throw error;
  }
  try {
    await plainPath(lockPath, "file");
    const root = await identity(directory);
    if (!sameIdentity(root, owner.rootIdentity)) fail("state-mismatch", "Managed state root identity changed under lock");
    const state = await readJson(join(directory, files.state), stateSchema);
    const journal = await readJson(join(directory, files.journal), journalSchema);
    if (!state && journal && !isFirstRunAbandonedJournal(journal)) fail("state-mismatch", "Journal exists without managed state");
    if (state && (state.markerId !== owner.markerId || !sameIdentity(state.rootIdentity, root)))
      fail("state-mismatch", "Managed state marker or root identity is ambiguous");
    if (journal && journal.markerId !== owner.markerId) fail("state-mismatch", "Journal marker is ambiguous");
    const currentState: ManagedBackupState = state ?? { format: managedBackupStateFormat, version: 1, markerId: owner.markerId, rootIdentity: root, current: null, pendingRetirement: null };
    let released = false;
    return {
      directory, db, owner, root, state: currentState, journal: journal ?? null,
      release() { if (released) return; released = true; try { if (db!.inTransaction) db!.exec("ROLLBACK"); } finally { db!.close(); } },
    };
  } catch (error) {
    try {
      if (db?.inTransaction) db.exec("ROLLBACK");
    } finally {
      db?.close();
    }
    throw error;
  }
}
async function saveState(locked: Locked, next: ManagedBackupState): Promise<void> {
  const parsed = stateSchema.parse(next);
  await atomicJson(join(locked.directory, files.state), parsed);
  locked.state = parsed;
}
async function saveJournal(locked: Locked, next: ManagedBackupJournal): Promise<void> {
  const parsed = journalSchema.parse(next);
  await atomicJson(join(locked.directory, files.journal), parsed);
  locked.journal = parsed;
}
type JournalBase = Omit<ManagedBackupJournal, "stage" | "notice" | "receipt" | "retirement" | "removal" | "updatedAt">;
type RetirementPointer = z.infer<typeof retirementPointerSchema>;
const journalAt = (base: JournalBase, stage: ManagedBackupJournal["stage"], notice: string | null = null, receipt: ManagedJournalReceipt | null = null,
  retirement: RetirementPointer | null = null, removal: ManagedRemovalProgress | null = null): ManagedBackupJournal =>
  journalSchema.parse({ ...base, stage, notice, receipt, retirement, removal, updatedAt: new Date().toISOString() });
const journalBaseOf = (journal: ManagedBackupJournal): JournalBase => {
  const { stage: _stage, notice: _notice, receipt: _receipt, retirement: _retirement, removal: _removal, updatedAt: _updatedAt, ...base } = journal;
  return base;
};
const journalMatchesPin = (journal: ManagedBackupJournal, pin: ManagedBackupPin): boolean =>
  journal.operationId === pin.pinId && equalPath(journal.containerPath, pin.containerPath) && sameIdentity(journal.containerIdentity, pin.containerIdentity) &&
  equalPath(journal.bundlePath, pin.bundlePath) && equalPath(journal.selectionPath, pin.selectionPath) && journal.selectionSha256 === pin.selectionSha256 &&
  equalPath(journal.destinationDirectory, pin.destinationDirectory);
async function operationMarker(containerPath: string): Promise<z.infer<typeof operationSchema>> {
  await plainPath(containerPath, "directory");
  const marker = await readJson(join(containerPath, files.operation), operationSchema);
  if (!marker) fail("ownership-uncertain", "Operation marker is missing");
  return marker;
}
interface SelectionStamp { path: string; sha256: string }
async function assertOwned(context: ManagedBackupContext, containerPath: string, expected: ManagedFileIdentity, operationId: string, bundlePath: string, allowIncomplete = false, stamp: SelectionStamp = { path: context.selection.path, sha256: context.selection.sha256 }): Promise<{ hasBundle: boolean }> {
  if (!sameIdentity(await identity(containerPath), expected)) fail("ownership-uncertain", "Operation container identity changed");
  const marker = await operationMarker(containerPath);
  if (marker.operationId !== operationId || !equalPath(marker.containerPath, containerPath) || !equalPath(marker.bundlePath, bundlePath) ||
      !equalPath(marker.selectionPath, stamp.path) || marker.selectionSha256 !== stamp.sha256 || !sameIdentity(marker.containerIdentity, expected))
    fail("ownership-uncertain", "Operation container ownership is ambiguous");
  const members = (await readdir(containerPath)).sort();
  const allowed: string[] = [files.bundle, files.operation].sort();
  if (members.some((member) => !allowed.includes(member))) fail("ownership-uncertain", "Unexpected operation container members");
  const hasBundle = members.includes(files.bundle);
  if (!allowIncomplete && (!hasBundle || members.length !== allowed.length)) fail("ownership-uncertain", "Operation container is not complete");
  if (hasBundle) await plainPath(bundlePath, "directory");
  return { hasBundle };
}
const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const bundleAggregate = (lines: string[]): string => sha256Hex(`${[...lines].sort().join("\n")}\n`);
export async function bundleProof(bundlePath: string): Promise<{ bundleSha256: string; manifestSha256: string }> {
  await plainPath(bundlePath, "directory");
  const rootMembers = (await readdir(bundlePath)).sort();
  const expectedMembers = [...managedBundleMembers].sort();
  const expectedWithPriceHistory = [...managedBundleMembers, PRICE_HISTORY_FILENAME].sort();
  const serialized = JSON.stringify(rootMembers);
  if (serialized !== JSON.stringify(expectedMembers) && serialized !== JSON.stringify(expectedWithPriceHistory))
    fail("verification-mismatch", "Bundle members do not exactly match the managed bundle contract");
  if (!(await lstat(join(bundlePath, "components"), { bigint: true })).isDirectory()) fail("verification-mismatch", "Bundle components member is not a directory");
  const lines: string[] = [];
  for (const entry of await readdir(bundlePath, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name), name = relative(bundlePath, path).replaceAll("\\", "/"), info = await lstat(path, { bigint: true });
    if (info.isSymbolicLink()) fail("verification-mismatch", "Bundle contains a linked path");
    if (info.isDirectory()) await plainPath(path, "directory");
    else if (info.isFile() && Number(info.nlink) === 1) lines.push(`${name}\0${await sha256File(path)}`);
    else fail("verification-mismatch", "Bundle contains an unsupported member");
  }
  if (!lines.some((line) => line.startsWith("backup.json\0")) || !lines.some((line) => line.startsWith("user.sqlite\0"))) fail("verification-mismatch", "Bundle proof is missing required files");
  return { bundleSha256: bundleAggregate(lines), manifestSha256: await sha256File(join(bundlePath, "backup.json")) };
}
async function retirementTreeDigest(root: string): Promise<string> {
  const pending = [root], rows: string[] = [];
  while (pending.length) {
    const path = pending.pop()!, info = await lstat(path, { bigint: true });
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1n)))
      fail("unsafe-path", "Retirement tree contains a link or unsupported member");
    const directory = info.isDirectory();
    rows.push(JSON.stringify([relative(root, path).replaceAll("\\", "/"), directory ? "directory" : "file",
      String(info.dev), String(info.ino), String(info.birthtimeNs),
      directory ? null : String(info.size), directory ? null : String(info.mtimeNs)]));
    if (directory) for (const name of await readdir(path)) pending.push(join(path, name));
  }
  return sha256Hex(rows.sort().join("\n") + "\n");
}
function assertPinMetadata(context: ManagedBackupContext, pin: ManagedBackupPin): void {
  // Historical pins keep the stable selection path and their own SHA/destination identity.
  // They intentionally do not track later selection-content or destination-folder changes.
  if (!equalPath(pin.selectionPath, context.selection.path))
    fail("state-mismatch", "Managed pin belongs to a different selection");
  if (!equalPath(dirname(pin.containerPath), pin.destinationDirectory) ||
      !basename(pin.containerPath).startsWith(managedContainerPrefix) || !equalPath(pin.bundlePath, join(pin.containerPath, files.bundle)))
    fail("state-mismatch", "Managed pin paths disagree with its recorded destination");
  for (const file of context.protectedFiles) {
    separate(pin.destinationDirectory, file.path, "Retained pin destination");
    separate(pin.containerPath, file.path, "Retained pin container");
    separate(pin.bundlePath, file.path, "Retained pin bundle");
  }
  separate(pin.destinationDirectory, context.selection.path, "Retained pin destination");
  separate(pin.containerPath, context.selection.path, "Retained pin container");
  separate(pin.bundlePath, context.selection.path, "Retained pin bundle");
  separate(pin.destinationDirectory, context.stateDirectory, "Retained pin destination");
  separate(pin.containerPath, context.stateDirectory, "Retained pin container");
  separate(pin.bundlePath, context.stateDirectory, "Retained pin bundle");
}
async function assertPinOwnedMetadata(context: ManagedBackupContext, pin: ManagedBackupPin): Promise<void> {
  assertPinMetadata(context, pin);
  await plainPath(pin.destinationDirectory, "directory");
  if (!sameIdentity(await identity(pin.destinationDirectory), pin.destinationIdentity))
    fail("state-mismatch", "Managed destination identity changed");
  await plainPath(pin.containerPath, "directory");
  await assertOwned(context, pin.containerPath, pin.containerIdentity, pin.pinId, pin.bundlePath, false, { path: pin.selectionPath, sha256: pin.selectionSha256 });
}
/** Metadata-only ownership check; returns released true only for a missing container in another folder. */
export async function assertManagedBackupInventoryPinOwnership(contextValue: unknown, pinValue: unknown, options: { allowAbsent?: boolean } = {}): Promise<{ released: boolean }> {
  const context = contextOf(contextValue), parsed = pinSchema.safeParse(pinValue);
  if (!parsed.success) fail("state-mismatch", "Invalid managed inventory pin");
  const pin = parsed.data;
  assertPinMetadata(context, pin);
  if (!(await exists(pin.containerPath))) {
    // A missing container for another folder is released history; for the
    // selected folder it is still a missing recovery and must fail closed.
    if (!equalPath(pin.destinationDirectory, context.destinationDirectory)) return { released: true };
    if (options.allowAbsent) return { released: false };
    fail("ownership-uncertain", "Missing current recovery container");
  }
  await assertPinOwnedMetadata(context, pin);
  return { released: false };
}
async function assertPinOnDisk(context: ManagedBackupContext, pin: ManagedBackupPin): Promise<void> {
  await assertPinOwnedMetadata(context, pin);
  const proof = await bundleProof(pin.bundlePath);
  if (proof.bundleSha256 !== pin.bundleSha256 || proof.manifestSha256 !== pin.manifestSha256)
    fail("verification-mismatch", "Pinned bundle proof no longer matches the recorded verification");
}
function canonicalRemovalPath(root: string, path: string): string {
  const offset = relative(root, path);
  if (!offset || isAbsolute(offset) || offset === ".." || offset.startsWith(`..${sep}`) || offset.includes(":"))
    fail("state-mismatch", "Removal member is outside the exact selected destination");
  if (sep === "/" && offset.includes("\\"))
    fail("ownership-uncertain", "A predecessor path contains a literal backslash and cannot be recorded for removal");
  return offset.replaceAll("/", "\\");
}
function linkFree(info: { isSymbolicLink(): boolean }): void {
  if (info.isSymbolicLink()) fail("ownership-uncertain", "Removal tree contains a linked member");
}
/**
 * Capture the exact current predecessor tree. The bundle aggregate/manifest
 * pair is derived from the captured bytes themselves, so a file changed and
 * restored between independent proofs cannot be admitted as owned.
 */
async function captureRemovalMembers(context: ManagedBackupContext, predecessor: ManagedBackupPin): Promise<ManagedRemovalMember[]> {
  const root = context.destinationDirectory;
  assertPinMetadata(context, predecessor);
  if (!equalPath(predecessor.destinationDirectory, root))
    fail("state-mismatch", "The predecessor is outside the exact selected backup folder");
  await plainPath(root, "directory");
  if (!sameIdentity(await identity(root), predecessor.destinationIdentity))
    fail("state-mismatch", "The selected destination identity changed");
  await assertPinOwnedMetadata(context, predecessor);
  const members = new Map<string, ManagedRemovalMember>();
  let current = root;
  for (const part of canonicalRemovalPath(root, predecessor.containerPath).split("\\")) {
    current = join(current, part);
    const relativePath = canonicalRemovalPath(root, current);
    members.set(relativePath.toLowerCase(), { relativePath, type: "directory", identity: await identity(current) });
  }
  const pending = [predecessor.containerPath];
  while (pending.length) {
    const path = pending.pop()!;
    for (const name of await readdir(path)) {
      const child = join(path, name), info = await lstat(child, { bigint: true });
      linkFree(info);
      const relativePath = canonicalRemovalPath(root, child);
      if (info.isDirectory()) {
        members.set(relativePath.toLowerCase(), { relativePath, type: "directory", identity: await identity(child) });
        pending.push(child);
      } else if (info.isFile() && Number(info.nlink) === 1) {
        members.set(relativePath.toLowerCase(), {
          relativePath, type: "file", identity: await identity(child),
          size: info.size.toString(), sha256: await sha256File(child),
        });
      } else fail("ownership-uncertain", `The predecessor contains an unsupported member: ${relativePath}`);
    }
  }
  const containerRel = canonicalRemovalPath(root, predecessor.containerPath);
  const bundleRel = canonicalRemovalPath(root, predecessor.bundlePath);
  const containerKey = containerRel.toLowerCase(), containerPrefix = `${containerKey}\\`;
  const markerKey = `${containerRel}\\${files.operation}`.toLowerCase();
  const bundlePrefix = `${bundleRel}\\`, bundleKeyPrefix = bundlePrefix.toLowerCase();
  // Only the exact bundle and its components root may exist without hashed
  // files beneath them; every other directory must be an ancestor of one.
  const directories = new Set([containerKey, bundleRel.toLowerCase(), `${bundleRel}\\components`.toLowerCase()]);
  const rows: string[] = [];
  let manifestSha256: string | undefined;
  for (const member of members.values()) {
    if (member.type !== "file") continue;
    const key = member.relativePath.toLowerCase();
    if (key === markerKey) continue;
    if (!key.startsWith(bundleKeyPrefix))
      fail("ownership-uncertain", `The predecessor has a member outside its exact container marker and bundle: ${member.relativePath}`);
    const name = member.relativePath.slice(bundlePrefix.length).replaceAll("\\", "/");
    rows.push(`${name}\0${member.sha256!}`);
    if (name === "backup.json") manifestSha256 = member.sha256;
    const parts = key.split("\\");
    for (let index = 1; index < parts.length; index += 1) directories.add(parts.slice(0, index).join("\\"));
  }
  for (const member of members.values()) {
    if (member.type !== "directory") continue;
    const key = member.relativePath.toLowerCase();
    if (key !== containerKey && !key.startsWith(containerPrefix))
      fail("ownership-uncertain", `The predecessor has a directory outside its exact container: ${member.relativePath}`);
    if (!directories.has(key)) fail("ownership-uncertain", `The predecessor contains an unverified directory: ${member.relativePath}`);
  }
  if (!manifestSha256) fail("verification-mismatch", "The captured predecessor has no backup.json manifest");
  if (bundleAggregate(rows) !== predecessor.bundleSha256 || manifestSha256 !== predecessor.manifestSha256)
    fail("verification-mismatch", "The captured predecessor content does not match its verified pin");
  const list = [...members.values()];
  assertRemovalMembers(list);
  await assertPinOwnedMetadata(context, predecessor);
  return list;
}
interface RemovalInspection { present: ManagedRemovalMember[]; absent: ManagedRemovalMember[] }
async function inspectRemovalMembers(intent: ManagedRemovalIntent, root: string): Promise<RemovalInspection> {
  assertRemovalMembers(intent.members);
  const pathKey = (path: string) => sep === "\\" ? path.toLowerCase() : path;
  const target = intent.predecessorPin.containerPath;
  const targetRel = pathKey(canonicalRemovalPath(root, target));
  const byPath = new Set(intent.members.map((member) => pathKey(member.relativePath)));
  const present: ManagedRemovalMember[] = [], absent: ManagedRemovalMember[] = [];
  for (const member of intent.members) {
    const key = pathKey(member.relativePath);
    if (key !== targetRel && !key.startsWith(`${targetRel}\\`))
      fail("state-mismatch", "The removal manifest names a member outside its exact predecessor");
    const path = join(root, ...member.relativePath.split("\\"));
    let info;
    try { info = await lstat(path, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { absent.push(member); continue; }
      throw error;
    }
    linkFree(info);
    if (!sameIdentity(await identity(path), member.identity))
      fail("ownership-uncertain", `The exact predecessor member identity changed: ${member.relativePath}`);
    if (member.type === "file") {
      if (!info.isFile() || Number(info.nlink) !== 1)
        fail("ownership-uncertain", `A predecessor file was replaced or linked: ${member.relativePath}`);
      if (info.size.toString() !== member.size || (await sha256File(path)) !== member.sha256)
        fail("verification-mismatch", `A predecessor file changed: ${member.relativePath}`);
    } else if (!info.isDirectory()) {
      fail("ownership-uncertain", `A predecessor directory was replaced: ${member.relativePath}`);
    }
    present.push(member);
  }
  if ((await exists(target))) {
    for (const member of present) {
      if (member.type !== "directory") continue;
      for (const name of await readdir(join(root, ...member.relativePath.split("\\")))) {
        const child = `${member.relativePath}\\${name}`;
        if ((sep === "/" && name.includes("\\")) || !byPath.has(pathKey(child)))
          fail("ownership-uncertain", `The predecessor gained an unplanned member: ${child}`);
      }
    }
  }
  return { present, absent };
}
function mergeRemovalOutcomes(previous: ManagedRemovalOutcome[], next: ManagedRemovalOutcome[]): ManagedRemovalOutcome[] {
  const merged = new Map(previous.map((outcome) => [outcome.relativePath.toLowerCase(), outcome]));
  for (const outcome of next) {
    const key = outcome.relativePath.toLowerCase(), old = merged.get(key);
    if (old?.status === "removed") continue;
    if (outcome.status === "removed" || !old) merged.set(key, outcome);
  }
  return [...merged.values()];
}
interface RemovalSettlement { status: "deleted" | "absent" | "pending"; notice: string }
function removalRefusal(result: { outcomes: ExactRemovalOutcome[] }): string | undefined {
  const refused = result.outcomes.find((outcome) => outcome.status === "refused");
  return refused?.status === "refused" ? `${refused.relativePath}: ${refused.reason} (${refused.detail})` : undefined;
}
/**
 * Delete a predecessor in place from the selected destination. The durable
 * intent, member manifest and last exact outcomes are written before the native
 * call; a lost response is settled by re-reading the exact tree on the next run.
 */
async function retireInPlace(context: ManagedBackupContext, locked: Locked, current: ManagedBackupPin, signal?: AbortSignal): Promise<RemovalSettlement> {
  const pending = locked.state.pendingRetirement;
  const predecessor = pending?.predecessor;
  if (!pending?.removal || !predecessor || !locked.owner || !current)
    return { status: "pending", notice: "The in-place removal intent is missing; no predecessor was removed." };
  if (equalPath(predecessor.containerPath, current.containerPath))
    return { status: "pending", notice: "The pending predecessor is the current recovery; no predecessor was removed." };
  if (locked.journal && (!journalMatchesPin(locked.journal, current) || locked.journal.predecessorPinId !== predecessor.pinId))
    return { status: "pending", notice: "The removal journal does not match the current successor and predecessor; no removal was attempted." };
  const paths = managedRemovalIntentPaths(locked.directory, predecessor.pinId);
  let progress: ManagedRemovalProgress = locked.journal?.removal ?? {
    intentPath: paths.intentPath, intentSha256: "", attemptedAt: null, refusal: null, outcomes: [],
  };
  const base: JournalBase = locked.journal ? journalBaseOf(locked.journal) : {
    format: managedBackupJournalFormat, version: 1, markerId: locked.owner.markerId, operationId: current.pinId,
    selectionPath: current.selectionPath, selectionSha256: current.selectionSha256, destinationDirectory: current.destinationDirectory,
    containerPath: current.containerPath, containerIdentity: current.containerIdentity, bundlePath: current.bundlePath,
    predecessorPinId: predecessor.pinId,
  };
  const saveProgress = async (next: ManagedRemovalProgress): Promise<void> => {
    await saveJournal(locked, locked.journal
      ? { ...locked.journal, removal: next, updatedAt: new Date().toISOString() }
      : journalAt(base, "quarantine-pending", null, null, null, next));
    progress = next;
  };
  try {
    await assertContextFiles(context);
    await assertLayout(context, false);
    if (!equalPath(predecessor.destinationDirectory, context.destinationDirectory))
      fail("state-mismatch", "The pending predecessor is outside the exact selected backup folder");
    // The successor and its selected destination are re-probed before every
    // resumed call, never only when the replacement was first published.
    await assertPinOnDisk(context, current);
    const rootIdentity = await identity(context.destinationDirectory);
    if (!sameIdentity(rootIdentity, current.destinationIdentity))
      fail("state-mismatch", "The selected destination changed before in-place removal");
    assertPinMetadata(context, predecessor);
    const predecessorPresent = await exists(predecessor.containerPath);
    if (predecessorPresent && !sameIdentity(await identity(predecessor.containerPath), predecessor.containerIdentity))
      fail("ownership-uncertain", "The pending predecessor container identity changed");
    // With the successor re-proven above, a predecessor that is already gone and has no usable
    // bound plan settles as absent (deletion not confirmed) instead of blocking every later backup.
    if (!predecessorPresent && (pending.removal.intentSha256 === null || !(await exists(paths.intentPath))))
      return await settleRemoval(locked, "absent", paths.intentPath);
    let intentEntry: { intent: ManagedRemovalIntent; intentPath: string; intentSha256: string };
    if (await exists(paths.intentPath)) {
      const stored = await readRemovalIntent(paths.intentPath);
      // An unbound intent is untrusted until the still-complete predecessor
      // independently proves its exact captured members.
      const members = pending.removal.intentSha256 === null
        ? await captureRemovalMembers(context, predecessor)
        : stored.intent.members;
      const expected: ManagedRemovalBinding = {
        markerId: locked.owner.markerId, ownerRootIdentity: locked.root,
        selectionPath: pending.predecessor.selectionPath, selectionSha256: pending.predecessor.selectionSha256,
        predecessorPin: pending.predecessor, successorPin: current,
        rootPath: context.destinationDirectory, rootIdentity, members,
      };
      assertRemovalBinding(stored.intent, expected);
      intentEntry = { intent: stored.intent, intentPath: paths.intentPath, intentSha256: stored.sha256 };
    } else {
      const members = await captureRemovalMembers(context, predecessor);
      intentEntry = await writeManagedRemovalIntent(locked.directory, {
        markerId: locked.owner.markerId, ownerRootIdentity: locked.root,
        selectionPath: pending.predecessor.selectionPath, selectionSha256: pending.predecessor.selectionSha256,
        predecessorPin: pending.predecessor, successorPin: current,
        rootPath: context.destinationDirectory, rootIdentity, members,
      });
    }
    if (pending.removal.intentSha256 !== null && pending.removal.intentSha256 !== intentEntry.intentSha256)
      fail("state-mismatch", "The persisted removal intent hash changed");
    if (pending.removal.intentSha256 === null)
      await saveState(locked, { ...locked.state, pendingRetirement: { ...pending, removal: { intentSha256: intentEntry.intentSha256 } } });
    // Exact results survive retries of the same intent; a different plan cannot
    // inherit them.
    if (progress.intentSha256 && progress.intentSha256 !== intentEntry.intentSha256)
      progress = { intentPath: intentEntry.intentPath, intentSha256: intentEntry.intentSha256, attemptedAt: null, refusal: null, outcomes: [] };
    if (!progress.intentSha256 || progress.intentSha256 !== intentEntry.intentSha256 || !equalPath(progress.intentPath, intentEntry.intentPath) ||
        progress.attemptedAt === null && progress.outcomes.length === 0 && progress.refusal === null)
      await saveProgress({ intentPath: intentEntry.intentPath, intentSha256: intentEntry.intentSha256, attemptedAt: progress.attemptedAt, refusal: progress.refusal, outcomes: progress.outcomes });
    const inspection = await inspectRemovalMembers(intentEntry.intent, context.destinationDirectory);
    const observations: ManagedRemovalOutcome[] = inspection.absent.map((member) => ({ relativePath: member.relativePath, type: member.type, status: "absent" }));
    let outcomes = mergeRemovalOutcomes(progress.outcomes, observations);
    if (inspection.present.length === 0) {
      const allRemoved = intentEntry.intent.members.every((member) => outcomes.some((outcome) => outcome.relativePath.toLowerCase() === member.relativePath.toLowerCase() && outcome.status === "removed"));
      // Persist the merged observations before the terminal state is cleared;
      // an interrupted acknowledgement must not leave an uncovered journal.
      await saveProgress({ ...progress, outcomes });
      return await settleRemoval(locked, allRemoved ? "deleted" : "absent", intentEntry.intentPath);
    }
    // Re-probe immediately before the native call so a successor or destination
    // change between capture and removal refuses the whole plan.
    await assertPinOnDisk(context, current);
    if (!sameIdentity(await identity(context.destinationDirectory), intentEntry.intent.rootIdentity))
      fail("state-mismatch", "The selected destination identity changed before in-place removal");
    await saveProgress({ ...progress, attemptedAt: new Date().toISOString(), refusal: null });
    signal?.throwIfAborted();
    const result = await removeExactManagedBackupMembers({
      root: context.destinationDirectory,
      rootIdentity: intentEntry.intent.rootIdentity,
      members: inspection.present,
    });
    const merged: ManagedRemovalOutcome[] = result.outcomes.flatMap((outcome) =>
      outcome.status === "refused" ? [] : [{ relativePath: outcome.relativePath, type: outcome.type, status: outcome.status }]);
    outcomes = mergeRemovalOutcomes(outcomes, merged);
    const refusal = removalRefusal(result);
    await saveProgress({ ...progress, refusal: refusal ? { relativePath: result.outcomes.find((outcome) => outcome.status === "refused")?.relativePath ?? "", reason: "refused", detail: refusal.slice(0, 500) } : null, outcomes });
    if (refusal) return { status: "pending", notice: `The predecessor was not fully deleted in place: ${refusal}` };
    const allRemoved = intentEntry.intent.members.every((member) => outcomes.some((outcome) => outcome.relativePath.toLowerCase() === member.relativePath.toLowerCase() && outcome.status === "removed"));
    if (allRemoved) return await settleRemoval(locked, "deleted", intentEntry.intentPath);
    const covered = intentEntry.intent.members.every((member) => outcomes.some((outcome) => outcome.relativePath.toLowerCase() === member.relativePath.toLowerCase()));
    if (covered) return await settleRemoval(locked, "absent", intentEntry.intentPath);
    return { status: "pending", notice: "The predecessor removal is incomplete; the verified successor remains current." };
  } catch (error) {
    const detail = (error instanceof Error ? error.message : "unknown removal failure").slice(0, 500);
    return { status: "pending", notice: `The predecessor was not deleted in place: ${detail}. The verified successor remains current and the exact removal will be retried.` };
  }
}
async function settleRemoval(locked: Locked, status: "deleted" | "absent", intentPath: string): Promise<RemovalSettlement> {
  await saveState(locked, { ...locked.state, pendingRetirement: null });
  await removeJournal(locked);
  // The terminal state is already durable; a leftover intent is bounded
  // metadata and never a payload, so cleanup failure cannot reopen the result.
  try { await unlink(intentPath); } catch { /* No payload is touched. */ }
  return { status, notice: "" };
}
async function removeJournal(locked: Locked): Promise<void> {
  const path = join(locked.directory, files.journal);
  if (!(await exists(path))) {
    locked.journal = null;
    return;
  }
  await plainPath(path, "file");
  await unlink(path);
  locked.journal = null;
}
interface ReceiptExpectation {
  context: ManagedBackupContext;
  targetKind: "predecessor" | "candidate";
  targetId: string;
  sourcePath: string;
  sourceIdentity: ManagedFileIdentity;
  bundleSha256: string | null;
  stamp?: SelectionStamp;
}
interface ValidatedReceipt { receipt: ManagedQuarantineReceipt; stored: ManagedJournalReceipt; retirement: RetirementPointer }
async function retireOwnedTarget(expected: ReceiptExpectation, locked: Locked, callbacks: ManagedQuarantineCallbacks, signal?: AbortSignal): Promise<ValidatedReceipt> {
  const { context, sourcePath, sourceIdentity, targetKind, targetId } = expected;
  const journal = locked.journal;
  if (!journal) fail("state-mismatch", "Retirement requires a persisted operation journal");
  let pointer = journal.retirement;
  // A journaled move is bound to the Trash root resolved when it began. A later
  // Trash-path change must finish at that recorded root (or give a clear refusal),
  // never become a permanent state mismatch.
  const effective: ManagedBackupContext = pointer
    ? { ...context, quarantineRoot: localPath(pointer.binding.quarantineRoot) }
    : context;
  const paths = managedRetirementPaths(effective.stateDirectory, effective.quarantineRoot, targetKind, targetId);
  if (pointer) {
    const binding = pointer.binding;
    if (binding.markerId !== locked.owner.markerId || !sameIdentity(binding.ownerRootIdentity, locked.root) ||
        !equalPath(binding.selectionPath, journal.selectionPath) || binding.selectionSha256 !== journal.selectionSha256 ||
        binding.targetKind !== targetKind || binding.targetId.toLowerCase() !== targetId.toLowerCase() ||
        !equalPath(binding.sourcePath, sourcePath) || !sameIdentity(binding.sourceIdentity, sourceIdentity) ||
        !equalPath(binding.destinationPath, paths.destinationPath) ||
        binding.successorPinId !== (locked.state.current?.pinId ?? null) ||
        (expected.bundleSha256 !== null && binding.bundleSha256 !== expected.bundleSha256))
      fail("state-mismatch", "Retirement intent does not match this operation and protected pin");
    const knownIntent = await verifyManagedRetirementIntent(effective.stateDirectory, binding);
    if (knownIntent.intentSha256 !== pointer.intentSha256) fail("receipt-invalid", "Known retirement intent hash changed");
    // This branch precedes every payload/root/probe read: SAFE is final even
    // when the user immediately removes the whole quarantined batch.
    if (await exists(paths.custodyPath)) {
      const checked = await verifyManagedRetirementCustody(effective.stateDirectory, binding, pointer.intentSha256);
      if (journal.receipt && (journal.receipt.receiptSha256 !== checked.custodySha256 ||
          !equalPath(journal.receipt.receiptPath, checked.custodyPath) ||
          canonicalRetirementRecord(journal.receipt.file) !== canonicalRetirementRecord(checked.custody)))
        fail("receipt-invalid", "Journal custody differs from its immutable outside record");
      return retirementResult(checked, pointer);
    }
    if (journal.receipt) fail("receipt-invalid", "Committed custody is missing; payload is never a fallback");
    if (!(await exists(effective.quarantineRoot))) {
      try { await ensureQuarantineRoot(effective); }
      catch (error) {
        fail("state-mismatch", `The previous backup replacement could not use its Trash folder ${effective.quarantineRoot}: ${error instanceof Error ? error.message : "unknown error"}. Fix that, then run the backup again.`);
      }
    }
  } else if (journal.receipt) fail("receipt-invalid", "Retirement receipt has no known pre-move intent");

  await assertContextFiles(effective);
  await assertLayout(effective);
  if (journal.selectionSha256 !== effective.selection.sha256)
    fail("selection-changed", "Uncommitted retirement belongs to a prior selection; refusing retargeting");
  if (locked.state.current) await assertPinOnDisk(effective, locked.state.current);
  const move = { targetKind, targetId, sourcePath, destinationPath: paths.destinationPath };
  if (await exists(sourcePath)) {
    signal?.throwIfAborted();
    await callbacks.beforeRetirementMove?.(move);
    await assertOwned(effective, sourcePath, sourceIdentity, targetId, join(sourcePath, files.bundle), targetKind === "candidate", expected.stamp);
    const sourceVolume = await lstat(sourcePath, { bigint: true });
    const quarantineVolume = await lstat(effective.quarantineRoot, { bigint: true });
    if (sourceVolume.dev !== quarantineVolume.dev) fail("unsupported", "Retirement requires a same-volume quarantine root");
    await plainPath(paths.destinationPath, "absent");
    const proof = expected.bundleSha256 === null ? null : await bundleProof(join(sourcePath, files.bundle));
    if (proof && proof.bundleSha256 !== expected.bundleSha256) fail("verification-mismatch", "Retirement source changed before its move");
    if (process.platform !== "win32") fail("unsupported", "Managed SAFE requires native Windows DELETE proof");
    const treeSha256 = await retirementTreeDigest(sourcePath);
    const native = await prepareArtifactDeletionAccess(sourcePath);
    const nativeProof = retirementNativeProofSchema.parse({
      platform: native.platform, deleteAccessVerified: native.deleteAccessVerified, members: native.members,
      files: native.files, directories: native.directories, bytes: native.bytes, checkedAt: native.checkedAt, treeSha256,
    });
    if (await retirementTreeDigest(sourcePath) !== treeSha256)
      fail("ownership-uncertain", "Retirement membership changed during native DELETE proof");
    await assertOwned(effective, sourcePath, sourceIdentity, targetId, join(sourcePath, files.bundle), targetKind === "candidate", expected.stamp);
    if (proof && (await bundleProof(join(sourcePath, files.bundle))).bundleSha256 !== proof.bundleSha256)
      fail("verification-mismatch", "Retirement source changed during deletion preparation");
    await assertContextFiles(effective);
    if (locked.state.current) await assertPinOnDisk(effective, locked.state.current);
    const binding: ManagedRetirementBinding = {
      markerId: locked.owner.markerId, ownerRootIdentity: locked.root, selectionPath: journal.selectionPath,
      selectionSha256: journal.selectionSha256, targetKind, targetId, sourcePath, sourceIdentity,
      destinationPath: paths.destinationPath, quarantineRoot: effective.quarantineRoot,
      quarantineRootIdentity: await identity(effective.quarantineRoot), bundleSha256: proof?.bundleSha256 ?? null,
      manifestSha256: proof?.manifestSha256 ?? null, successorPinId: locked.state.current?.pinId ?? null,
    };
    if (pointer) {
      const previous = (await verifyManagedRetirementIntent(effective.stateDirectory, pointer.binding)).intent;
      assertRetirementBinding(previous, binding);
      const { checkedAt: _oldTime, ...oldProof } = previous.nativeProof;
      const { checkedAt: _newTime, ...freshProof } = nativeProof;
      if (canonicalRetirementRecord(oldProof) !== canonicalRetirementRecord(freshProof))
        fail("ownership-uncertain", "Retirement members differ from the journaled native proof");
    }
    else {
      const intent = await writeManagedRetirementIntent(effective.stateDirectory, binding, nativeProof);
      pointer = { binding, intentSha256: intent.intentSha256 };
      await saveJournal(locked, { ...journal, retirement: pointer, updatedAt: new Date().toISOString() });
    }
    if (await retirementTreeDigest(sourcePath) !== treeSha256)
      fail("ownership-uncertain", "Retirement membership changed before the move");
    await plainPath(paths.destinationPath, "absent");
    await plainPath(effective.quarantineRoot, "directory");
    signal?.throwIfAborted();
    // Core owns the only move. No adapter can forge a receipt or choose a root.
    await rename(sourcePath, paths.destinationPath);
    await callbacks.afterRetirementMove?.(move);
  }
  if (!pointer) fail("receipt-invalid", "Absent retirement source has no pre-move intent");
  await verifyManagedRetirementIntent(effective.stateDirectory, pointer.binding);
  // Atomic move confirmation only. All content/native checks finished above.
  if (await exists(sourcePath)) fail("receipt-invalid", "Retirement source is still present");
  if (!(await exists(paths.destinationPath))) {
    // A move was authorized (intent persisted before it) and the source is gone, but no
    // custody exists and the destination is empty (typically crash after rename, then Trash emptied). The intent/binding above matched exactly, and there is no
    // payload left to read: finish with an explicit destination-absent marker.
    await plainPath(paths.destinationPath, "absent");
    // Same as the normal path: the root must exist now (identity() fails closed on a missing or replaced-by-file root).
    const committed = await writeManagedRetirementCustody(effective.stateDirectory, { ...pointer.binding, quarantineRootIdentity: await identity(effective.quarantineRoot) }, {
      intentPath: paths.intentPath, intentSha256: pointer.intentSha256,
    }, null, { destinationAbsentAtCommit: true });
    return retirementResult(committed, pointer);
  }
  await plainPath(paths.destinationPath, "directory");
  const moved = await identity(paths.destinationPath);
  if (!sameIdentity(moved, sourceIdentity)) fail("receipt-invalid", "Moved root does not match the exact source");
  await assertContextFiles(effective);
  if (locked.state.current) await assertPinOnDisk(effective, locked.state.current);
  // The recorded root identity is informational: name the folder that now holds the payload.
  const committed = await writeManagedRetirementCustody(effective.stateDirectory, { ...pointer.binding, quarantineRootIdentity: await identity(effective.quarantineRoot) }, {
    intentPath: paths.intentPath, intentSha256: pointer.intentSha256,
  }, moved);
  return retirementResult(committed, pointer);
}
function retirementResult(checked: { custody: ManagedRetirementCustody; custodyPath: string; custodySha256: string }, retirement: RetirementPointer): ValidatedReceipt {
  const file = checked.custody;
  return {
    receipt: quarantineEnvelopeSchema.parse({ verified: true, decision: "SAFE TO DELETE", sourcePath: file.sourcePath,
      destinationPath: file.destinationPath, receiptPath: checked.custodyPath, receiptSha256: checked.custodySha256,
      sourceAbsent: true, ...(file.destinationAbsentAtCommit ? { destinationAbsentAtCommit: true as const } : {}), targetKind: file.targetKind, targetId: file.targetId }),
    stored: { receiptPath: checked.custodyPath, receiptSha256: checked.custodySha256, file }, retirement,
  };
}
async function readCandidates(context: ManagedBackupContext): Promise<ManagedBackupCandidateInventory[]> {
  const entries = (await readdir(context.destinationDirectory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
  const candidates: ManagedBackupCandidateInventory[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(managedContainerPrefix)) continue;
    const path = join(context.destinationDirectory, entry.name);
    await plainPath(path, "directory");
    const containerIdentity = await identity(path);
    const marker = await operationMarker(path);
    if (!equalPath(marker.selectionPath, context.selection.path))
      fail("ownership-uncertain", "Managed container belongs to a different selection");
    await assertOwned(context, path, containerIdentity, marker.operationId, marker.bundlePath, true, { path: marker.selectionPath, sha256: marker.selectionSha256 });
    const members = (await readdir(path)).sort();
    candidates.push({ path, identity: containerIdentity, operationId: marker.operationId, bundlePath: marker.bundlePath, hasBundle: members.includes(files.bundle), members });
  }
  return candidates;
}
async function fileStamp(path: string): Promise<string> {
  try {
    const info = await lstat(path, { bigint: true });
    return `${info.isFile() ? "file" : info.isDirectory() ? "directory" : "other"}:${info.dev}:${info.ino}:${info.birthtimeNs}:${info.size}:${info.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}
async function metadataStamps(directory: string): Promise<string> {
  return JSON.stringify(await Promise.all([files.owner, files.state, files.journal].map((name) => fileStamp(join(directory, name)))));
}
async function candidateStamps(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.startsWith(managedContainerPrefix)).sort();
  return JSON.stringify(await Promise.all(names.map(async (name) => `${name}:${await fileStamp(join(directory, name))}`)));
}
interface InventorySnapshot { state: ManagedBackupState; journal: ManagedBackupJournal | null; candidates: ManagedBackupCandidateInventory[] }
async function readInventorySnapshot(context: ManagedBackupContext): Promise<InventorySnapshot> {
  const directory = context.stateDirectory;
  const owner = await readOwner(context);
  const root = await identity(directory);
  if (!sameIdentity(root, owner.rootIdentity)) fail("state-mismatch", "Managed state root identity changed");
  const lockPath = join(directory, files.lock), lockExists = await exists(lockPath);
  if (lockExists) await plainPath(lockPath, "file");
  for (const suffix of ["-journal", "-wal", "-shm"])
    if (await exists(`${lockPath}${suffix}`)) fail("lock-busy", "Managed lock metadata has an active sidecar; retry when no operation is active");
  const before = await metadataStamps(directory), beforeCandidates = await candidateStamps(context.destinationDirectory);
  let db: Database.Database | undefined;
  try {
    // Read-only connection: no schema creation, write transaction, or lock-file mutation.
    // An absent lock file is also read as metadata only; it is never recreated here.
    if (lockExists) {
      db = new Database(lockPath, { readonly: true, fileMustExist: true, timeout: 0 });
      db.pragma("busy_timeout = 0");
      db.pragma("query_only = ON");
      db.exec("BEGIN");
      const schema = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
      if (schema.length !== 1 || schema[0]?.name !== "mutex")
        fail("unknown-state", "Managed lock metadata is not the expected mutex database");
    }
    const state = await readJson(join(directory, files.state), stateSchema);
    const journal = await readJson(join(directory, files.journal), journalSchema);
    const candidates = await readCandidates(context);
    if (lockExists !== (await exists(lockPath)) || (await metadataStamps(directory)) !== before || (await candidateStamps(context.destinationDirectory)) !== beforeCandidates)
      fail("lock-busy", "Managed metadata changed while inventory was being read; retry when no operation is active");
    if (!state && journal && !isFirstRunAbandonedJournal(journal)) fail("state-mismatch", "Journal exists without managed state");
    if (state && (state.markerId !== owner.markerId || !sameIdentity(state.rootIdentity, root)))
      fail("state-mismatch", "Managed state marker or root identity is ambiguous");
    if (journal && (journal.markerId !== owner.markerId || !equalPath(journal.selectionPath, owner.selectionPath)))
      fail("state-mismatch", "Journal marker or selection is ambiguous");
    return {
      state: state ?? { format: managedBackupStateFormat, version: 1, markerId: owner.markerId, rootIdentity: root, current: null, pendingRetirement: null },
      journal: journal ?? null,
      candidates,
    };
  } catch (error) {
    if (error instanceof ManagedBackupError) throw error;
    if (/SQLITE_BUSY|database is locked/iu.test(String((error as Error).message)))
      fail("lock-busy", "Managed metadata is busy; no inventory snapshot was taken and no lock was created");
    if (/SQLITE_NOTADB|file is not a database/iu.test(String((error as Error).message)))
      fail("unknown-state", "Managed lock metadata is not the expected mutex database");
    throw error;
  } finally {
    try { if (db?.inTransaction) db.exec("ROLLBACK"); } catch { /* The transaction is read-only. */ }
    db?.close();
  }
}
/** When the current verified backup in the selected folder was verified; undefined when there is none. */
export async function readManagedLastVerifiedAt(context: Pick<ManagedBackupContext, "stateDirectory" | "destinationDirectory">): Promise<string | undefined> {
  const pin = (await readJson(join(context.stateDirectory, files.state), stateSchema))?.current;
  if (!pin || !equalPath(pin.destinationDirectory, context.destinationDirectory) || !(await exists(pin.bundlePath))) return undefined;
  const verifiedAt = new Date(pin.verifiedAt);
  return Number.isNaN(verifiedAt.getTime()) ? undefined : verifiedAt.toISOString();
}
export async function readInventory(contextValue: unknown): Promise<ManagedBackupInventory> {
  const context = contextOf(contextValue);
  await assertContextFiles(context);
  // Read-only recovery inspection does not depend on a disposable Trash root.
  await assertLayout(context, false);
  if (!(await exists(context.stateDirectory))) return { enrolled: false, current: null, pendingRetirement: null, journal: null, candidates: [] };
  await plainPath(context.stateDirectory, "directory");
  const snapshot = await readInventorySnapshot(context);
  return { enrolled: true, current: snapshot.state.current, pendingRetirement: snapshot.state.pendingRetirement, journal: snapshot.journal, candidates: snapshot.candidates };
}
function receiptExpectation(context: ManagedBackupContext, targetKind: "predecessor" | "candidate", targetId: string, sourcePath: string, sourceIdentity: ManagedFileIdentity, bundleSha256: string | null): ReceiptExpectation {
  return { context, targetKind, targetId, sourcePath, sourceIdentity, bundleSha256 };
}
export interface ManagedBackupCopyResult { status: "copied"; operationId: string; containerPath: string; bundlePath: string; predecessorPinId: string | null }
/** A created, journaled, not yet verified candidate: the state between the copy and verify phases. */
interface Candidate { base: JournalBase; predecessor: ManagedBackupPin | null; destinationIdentity: ManagedFileIdentity; operationId: string; containerPath: string; bundlePath: string }
async function withLock<T>(contextValue: unknown, signal: AbortSignal | undefined, work: (context: ManagedBackupContext, locked: Locked) => Promise<T>): Promise<T> {
  const context = contextOf(contextValue);
  signal?.throwIfAborted();
  await assertContextFiles(context);
  // New replacements delete in place and never require or create a Trash root.
  // Legacy custody replay asks for the Trash layout only when it actually moves.
  await assertLayout(context, false);
  const locked = await openLocked(context);
  try {
    signal?.throwIfAborted();
    return await work(context, locked);
  } finally {
    locked.release();
  }
}
// Copy phase: create the bundle beside the current pin and journal `created`. Nothing is pinned
// and the predecessor is neither replaced nor moved; verification is the other phase.
async function copyPhase(context: ManagedBackupContext, locked: Locked, callbacks: Pick<ManagedBackupCallbacks, "createBundle">, signal: AbortSignal | undefined): Promise<Candidate> {
  await adoptFolder(context, locked);
  if (locked.journal || locked.state.pendingRetirement) fail("reconciliation-required", "A prior managed operation must be reconciled before a new backup");
  const stray = (await readCandidates(context)).find((candidate) => !locked.state.current || !equalPath(candidate.path, locked.state.current.containerPath));
  if (stray) fail("reconciliation-required", `This folder holds a managed backup that is not the current one (${stray.path}). Choose another folder, or move that backup out of this folder yourself`);
  await assertContextFiles(context);
  // Validate the existing baseline before creating anything new, so an invalid current pin
  // cannot leave a preventable orphan candidate behind.
  const predecessor = locked.state.current;
  if (predecessor) await assertPinOnDisk(context, predecessor);
  const destinationIdentity = await identity(context.destinationDirectory);
  const operationId = randomUUID();
  const containerPath = join(context.destinationDirectory, `${managedContainerPrefix}${operationId}`);
  const bundlePath = join(containerPath, files.bundle);
  await plainPath(containerPath, "absent");
  await mkdir(containerPath);
  const containerIdentity = await identity(containerPath);
  await writeExclusive(join(containerPath, files.operation), {
    format: managedBackupOperationFormat, version: 1, operationId, selectionPath: context.selection.path, selectionSha256: context.selection.sha256,
    containerPath, containerIdentity, bundlePath, owned: true, createdAt: new Date().toISOString(),
  });
  await assertOwned(context, containerPath, containerIdentity, operationId, bundlePath, true);
  const base: JournalBase = {
    format: managedBackupJournalFormat, version: 1, markerId: locked.owner.markerId, operationId, selectionPath: context.selection.path,
    selectionSha256: context.selection.sha256, destinationDirectory: context.destinationDirectory, containerPath, containerIdentity, bundlePath,
    predecessorPinId: predecessor?.pinId ?? null,
  };
  await saveJournal(locked, journalAt(base, "creating"));
  await callbacks.createBundle({ bundlePath, containerPath, operationId, signal });
  await assertOwned(context, containerPath, containerIdentity, operationId, bundlePath);
  await saveJournal(locked, journalAt(base, "created"));
  return { base, predecessor, destinationIdentity, operationId, containerPath, bundlePath };
}
// Rebuild the candidate of an interrupted or split run from its `created` journal, refusing anything
// that no longer matches the selection, folder, predecessor or owned container.
async function resumeCandidate(context: ManagedBackupContext, locked: Locked): Promise<Candidate> {
  await adoptFolder(context, locked);
  const journal = locked.journal;
  if (!journal || journal.stage !== "created") fail("state-mismatch", "No copied backup is waiting for verification");
  if (locked.state.pendingRetirement) fail("reconciliation-required", "A prior managed operation must be reconciled before verification");
  if (!equalPath(journal.selectionPath, context.selection.path) || journal.selectionSha256 !== context.selection.sha256 ||
      !equalPath(journal.destinationDirectory, context.destinationDirectory))
    fail("state-mismatch", "The copied backup belongs to a different selection or folder");
  const predecessor = locked.state.current;
  if ((predecessor?.pinId ?? null) !== journal.predecessorPinId) fail("state-mismatch", "The current backup changed since this copy was made");
  await assertContextFiles(context);
  if (predecessor) await assertPinOnDisk(context, predecessor);
  await assertOwned(context, journal.containerPath, journal.containerIdentity, journal.operationId, journal.bundlePath);
  return { base: journalBaseOf(journal), predecessor, destinationIdentity: await identity(context.destinationDirectory), operationId: journal.operationId, containerPath: journal.containerPath, bundlePath: journal.bundlePath };
}
// Verify phase: the full verification; only a verified candidate is pinned and retires the predecessor.
async function reclaimAfterPublication(
  callbacks: Omit<ManagedBackupCallbacks, "createBundle">,
  context: ManagedBackupContext,
  currentBundlePath: string,
): Promise<void> {
  if (!callbacks.reclaimSharedComponents) return;
  try {
    await callbacks.reclaimSharedComponents({ destinationDirectory: context.destinationDirectory, currentBundlePath });
  } catch {
    // Pruning is a separate warning; a verified backup is never turned into a failure by cleanup.
  }
}
async function verifyPhase(context: ManagedBackupContext, locked: Locked, callbacks: Omit<ManagedBackupCallbacks, "createBundle">, candidate: Candidate, signal: AbortSignal | undefined): Promise<ManagedBackupResult> {
  const { base, predecessor, destinationIdentity, operationId, containerPath, bundlePath } = candidate;
  signal?.throwIfAborted();
  let verification: ManagedBundleVerification;
  let proof: { bundleSha256: string; manifestSha256: string };
  try {
    const parsed = verificationProofSchema.safeParse(await callbacks.verifyBundle({ bundlePath, containerPath, operationId, signal }));
    if (!parsed.success) fail("verification-mismatch", "Verifier did not return complete proof");
    verification = parsed.data;
    proof = await bundleProof(bundlePath);
    if (proof.bundleSha256 !== verification.bundleSha256 || proof.manifestSha256 !== verification.manifestSha256)
      fail("verification-mismatch", "Verifier proof does not match the actual bundle contents");
  } catch (error) {
    // A cancel leaves the copy resumable; a real failure flags the candidate and keeps the predecessor current.
    if (!signal?.aborted) await saveJournal(locked, journalAt(base, "failed", error instanceof Error ? error.message : "Verification failed"));
    throw error;
  }
  // The asynchronous create/verify work may have overlapped a selection or protected-input
  // change. Do not persist a verified/proven state for historical inputs that are no longer current.
  await assertContextFiles(context);
  signal?.throwIfAborted();
  await saveJournal(locked, journalAt(base, "verified"));
  if (!sameIdentity(await identity(context.destinationDirectory), destinationIdentity)) fail("state-mismatch", "Managed destination identity changed during verification");
  const pin: ManagedBackupPin = {
    pinId: operationId, selectionPath: context.selection.path, selectionSha256: context.selection.sha256, destinationDirectory: context.destinationDirectory,
    destinationIdentity, containerPath, bundlePath, containerIdentity: base.containerIdentity, bundleSha256: proof.bundleSha256, manifestSha256: proof.manifestSha256,
    verificationId: verification.verificationId, verifiedAt: new Date().toISOString(),
  };
  await assertPinOnDisk(context, pin);
  await saveJournal(locked, journalAt(base, "publishing"));
  // A newly published predecessor is removed in place only. Legacy pending
  // custody/Trash stays in retireOwnedTarget for an already-pending state.
  const pending = predecessor
    ? { predecessor, reason: "superseded by an independently verified managed pin", noticedAt: new Date().toISOString(), removal: { intentSha256: null } }
    : null;
  // Revalidate immediately before the publication write so a change after verification
  // cannot publish a pin that claims the historical selection/input proof.
  await assertContextFiles(context);
  signal?.throwIfAborted();
  await saveState(locked, { ...locked.state, current: pin, pendingRetirement: pending });
  await saveJournal(locked, journalAt(base, predecessor ? "quarantine-pending" : "complete"));
  if (!predecessor) {
    await removeJournal(locked);
    await reclaimAfterPublication(callbacks, context, bundlePath);
    return { status: "published", pin, previousPinId: null, retirement: { status: "none" } };
  }
  // New pending predecessors are always settled by the exact in-place path.
  await assertPinOnDisk(context, pin);
  const settled = await retireInPlace(context, locked, pin, signal);
  if (settled.status === "pending")
    return { status: "published", pin, previousPinId: predecessor.pinId, retirement: { status: "pending", notice: settled.notice, sourcePath: predecessor.containerPath, safeToDelete: false } };
  await reclaimAfterPublication(callbacks, context, bundlePath);
  return { status: "published", pin, previousPinId: predecessor.pinId, retirement: { status: settled.status } };
}
/** Both phases under one lock hold: create, verify, publish, then retire the predecessor. */
export async function runManagedBackup(contextValue: unknown, callbacks: ManagedBackupCallbacks, options: { signal?: AbortSignal } = {}): Promise<ManagedBackupResult> {
  return withLock(contextValue, options.signal, async (context, locked) =>
    verifyPhase(context, locked, callbacks, await copyPhase(context, locked, callbacks, options.signal), options.signal));
}
/** Phase 1 alone: leaves a journaled `created` candidate; the current pin and its backup are untouched. */
export async function copyManagedBackup(contextValue: unknown, callbacks: Pick<ManagedBackupCallbacks, "createBundle">, options: { signal?: AbortSignal } = {}): Promise<ManagedBackupCopyResult> {
  return withLock(contextValue, options.signal, async (context, locked) => {
    const candidate = await copyPhase(context, locked, callbacks, options.signal);
    return { status: "copied", operationId: candidate.operationId, containerPath: candidate.containerPath, bundlePath: candidate.bundlePath, predecessorPinId: candidate.predecessor?.pinId ?? null };
  });
}
/** Phase 2 alone: verify the `created` candidate left by phase 1 or an interrupted run, then publish as usual. */
export async function verifyManagedBackup(contextValue: unknown, callbacks: Omit<ManagedBackupCallbacks, "createBundle">, options: { signal?: AbortSignal } = {}): Promise<ManagedBackupResult> {
  return withLock(contextValue, options.signal, async (context, locked) =>
    verifyPhase(context, locked, callbacks, await resumeCandidate(context, locked), options.signal));
}
// One folder at a time. State left by a folder the user released is that folder's history. While
// the old folder is still there, unfinished work blocks (naming the folder) and a finished pin is
// set aside; once it is gone or replaced there is nothing left to finish or protect, so its state is
// dropped. This folder starts its own index; the old folder's backups are never read, moved or deleted.
async function adoptFolder(context: ManagedBackupContext, locked: Locked): Promise<void> {
  const { current, pendingRetirement } = locked.state;
  const unfinished = locked.journal?.destinationDirectory ?? pendingRetirement?.predecessor.destinationDirectory;
  const owner = unfinished ?? current?.destinationDirectory;
  const here = owner !== undefined && equalPath(owner, context.destinationDirectory);
  if (owner === undefined || (here && !current)) return;
  let present = false;
  try { const found = await identity(owner); present = !current || sameIdentity(found, current.destinationIdentity); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (here && present) return;
  if (present && unfinished)
    fail("reconciliation-required", `Backup replacement for ${owner} was not finished. Choose that folder again and run a backup there first`);
  if (!present && locked.journal) await removeJournal(locked);
  await saveState(locked, { ...locked.state, current: null, pendingRetirement: null });
}
async function finishPendingRetirement(context: ManagedBackupContext, locked: Locked, callbacks: ManagedQuarantineCallbacks, signal?: AbortSignal): Promise<ManagedReconcileResult> {
  const pending = locked.state.pendingRetirement;
  const current = locked.state.current;
  if (!pending || !current || equalPath(current.containerPath, pending.predecessor.containerPath))
    fail("state-mismatch", "Pending retirement cannot identify a protected predecessor and verified successor");
  if (pending.removal) {
    const settled = await retireInPlace(context, locked, current, signal);
    if (settled.status === "pending")
      return { status: "pending", current, notice: settled.notice, sourcePath: pending.predecessor.containerPath };
    return { status: settled.status, current };
  }
  const journal = locked.journal;
  if (journal && (!journalMatchesPin(journal, current) || journal.predecessorPinId !== pending.predecessor.pinId ||
      !["publishing", "pinned", "quarantine-pending", "complete"].includes(journal.stage)))
    fail("state-mismatch", "Journal does not match the pending retirement");
  if (journal?.stage === "complete" && !journal.receipt)
    fail("state-mismatch", "Completed retirement journal is missing its stored receipt");
  const expected = receiptExpectation(context, "predecessor", pending.predecessor.pinId, pending.predecessor.containerPath, pending.predecessor.containerIdentity, pending.predecessor.bundleSha256);
  if (!journal) {
    const base: JournalBase = {
      format: managedBackupJournalFormat, version: 1, markerId: locked.owner.markerId, operationId: current.pinId, selectionPath: current.selectionPath,
      selectionSha256: current.selectionSha256, destinationDirectory: current.destinationDirectory, containerPath: current.containerPath,
      containerIdentity: current.containerIdentity, bundlePath: current.bundlePath, predecessorPinId: pending.predecessor.pinId,
    };
    await saveJournal(locked, journalAt(base, "quarantine-pending"));
  }
  const validated = await retireOwnedTarget({ ...expected, stamp: { path: pending.predecessor.selectionPath, sha256: pending.predecessor.selectionSha256 } }, locked, callbacks, signal);
  await saveJournal(locked, journalAt(journalBaseOf(locked.journal!), "complete", null, validated.stored, validated.retirement));
  await saveState(locked, { ...locked.state, pendingRetirement: null });
  await removeJournal(locked);
  return { status: "retired", current, receipt: validated.receipt };
}
async function retireAbandonedCandidate(context: ManagedBackupContext, locked: Locked, callbacks: ManagedQuarantineCallbacks, signal?: AbortSignal): Promise<ManagedReconcileResult> {
  const journal = locked.journal;
  const current = locked.state.current;
  if (!journal) fail("state-mismatch", "No managed journal exists for candidate reconciliation");
  if (current && equalPath(current.containerPath, journal.containerPath)) fail("state-mismatch", "Journal candidate is already the current pin");
  if (!equalPath(journal.selectionPath, context.selection.path)) fail("state-mismatch", "Journal candidate belongs to a different selection");
  if (!["creating", "created", "verified", "publishing", "failed", "complete"].includes(journal.stage)) fail("state-mismatch", "Journal stage cannot be treated as an abandoned candidate");
  if (journal.stage === "complete" && !journal.receipt) fail("state-mismatch", "Completed candidate journal is missing its stored receipt");
  const stamp: SelectionStamp = { path: journal.selectionPath, sha256: journal.selectionSha256 };
  let bundleSha256: string | null = journal.retirement?.binding.bundleSha256 ?? null;
  // After custody exists, neither the retired source nor its destination is read.
  if (!journal.retirement && await exists(journal.containerPath)) {
    await assertOwned(context, journal.containerPath, journal.containerIdentity, journal.operationId, journal.bundlePath, true, stamp);
    if (!["creating", "failed"].includes(journal.stage)) bundleSha256 = (await bundleProof(journal.bundlePath)).bundleSha256;
  }
  const expected = receiptExpectation(context, "candidate", journal.operationId, journal.containerPath, journal.containerIdentity, bundleSha256);
  const validated = await retireOwnedTarget({ ...expected, stamp }, locked, callbacks, signal);
  await saveJournal(locked, journalAt(journalBaseOf(journal), "complete", null, validated.stored, validated.retirement));
  await removeJournal(locked);
  return { status: "retired", current, receipt: validated.receipt };
}
export async function reconcile(contextValue: unknown, callbacks: ManagedQuarantineCallbacks, options: { signal?: AbortSignal } = {}): Promise<ManagedReconcileResult> {
  const context = contextOf(contextValue);
  const signal = options.signal;
  // SAFE replay needs only owned state metadata, even if Trash was removed.
  // The common retirement owner validates layout before any new payload work.
  if (!(await exists(context.stateDirectory))) {
    await assertContextFiles(context);
    await assertLayout(context, false);
    return { status: "clean", current: null };
  }
  await plainPath(context.stateDirectory, "directory");
  const locked = await openLocked(context);
  try {
    await adoptFolder(context, locked);
    const current = locked.state.current;
    const removal = locked.journal?.removal;
    if (locked.journal && removal && !locked.state.pendingRetirement) {
      // A crash after the pending marker was cleared but before the journal ack
      // must not strand an otherwise completed exact removal.
      const journal = locked.journal;
      if (!current || !journalMatchesPin(journal, current))
        fail("state-mismatch", "A completed in-place removal journal no longer matches the current pin");
      if (!journal.predecessorPinId) fail("state-mismatch", "A completed in-place removal journal has no predecessor");
      const paths = managedRemovalIntentPaths(locked.directory, journal.predecessorPinId);
      if (!equalPath(removal.intentPath, paths.intentPath))
        fail("state-mismatch", "The completed in-place removal journal names a different intent path");
      const stored = await readRemovalIntent(paths.intentPath);
      if (stored.sha256 !== removal.intentSha256)
        fail("state-mismatch", "The completed in-place removal journal does not bind its intent");
      const intent = stored.intent, predecessor = intent.predecessorPin;
      if (intent.markerId !== locked.owner.markerId || !sameIdentity(intent.ownerRootIdentity, locked.root) ||
          !equalPath(intent.selectionPath, current.selectionPath) || intent.selectionSha256 !== predecessor.selectionSha256 ||
          canonicalRetirementRecord(intent.successorPin) !== canonicalRetirementRecord(current) ||
          !equalPath(intent.rootPath, current.destinationDirectory) ||
          !sameIdentity(intent.rootIdentity, current.destinationIdentity) ||
          predecessor.pinId !== journal.predecessorPinId || predecessor.pinId === current.pinId ||
          !equalPath(predecessor.selectionPath, current.selectionPath) ||
          !equalPath(predecessor.destinationDirectory, current.destinationDirectory) ||
          !equalPath(predecessor.containerPath, join(current.destinationDirectory, basename(predecessor.containerPath))) ||
          !equalPath(predecessor.bundlePath, join(predecessor.containerPath, files.bundle)))
        fail("state-mismatch", "The completed in-place removal intent does not bind the current operation");
      const outcomes = removal.outcomes;
      const covered = intent.members.every((member) => outcomes.some((outcome) => outcome.relativePath.toLowerCase() === member.relativePath.toLowerCase()));
      if (!covered) fail("state-mismatch", "The completed in-place removal journal does not cover every member");
      const allRemoved = intent.members.every((member) => outcomes.some((outcome) => outcome.relativePath.toLowerCase() === member.relativePath.toLowerCase() && outcome.status === "removed"));
      // The existing terminal cleanup clears state, the journal and its owned intent.
      const status = allRemoved ? "deleted" : "absent";
      await settleRemoval(locked, status, paths.intentPath);
      return { status, current };
    }
    const recorded = locked.journal?.retirement;
    if (recorded && locked.journal) {
      const journal = locked.journal, binding = recorded.binding;
      const paths = managedRetirementPaths(context.stateDirectory, context.quarantineRoot, binding.targetKind, binding.targetId);
      if (await exists(paths.custodyPath)) {
        // Bind replay to the known owner, operation and protected pin before any
        // live selection/config/current-payload validation. Past SAFE is final.
        if (binding.targetKind === "predecessor") {
          if (!current || !journalMatchesPin(journal, current) || journal.predecessorPinId !== binding.targetId)
            fail("state-mismatch", "Committed predecessor custody does not match the current operation");
          const pending = locked.state.pendingRetirement?.predecessor;
          if (pending && (pending.pinId !== binding.targetId || !equalPath(pending.containerPath, binding.sourcePath) ||
              !sameIdentity(pending.containerIdentity, binding.sourceIdentity) || pending.bundleSha256 !== binding.bundleSha256 ||
              pending.manifestSha256 !== binding.manifestSha256))
            fail("state-mismatch", "Committed custody differs from the pending predecessor");
        } else if (journal.operationId !== binding.targetId || !equalPath(journal.containerPath, binding.sourcePath) ||
            !sameIdentity(journal.containerIdentity, binding.sourceIdentity) ||
            current && equalPath(current.containerPath, binding.sourcePath))
          fail("state-mismatch", "Committed candidate custody does not match the abandoned operation");
        const expected = receiptExpectation(context, binding.targetKind, binding.targetId,
          binding.sourcePath, binding.sourceIdentity, binding.bundleSha256);
        const validated = await retireOwnedTarget(expected, locked, callbacks, signal);
        await saveJournal(locked, journalAt(journalBaseOf(journal), "complete", null, validated.stored, validated.retirement));
        if (binding.targetKind === "predecessor") await saveState(locked, { ...locked.state, pendingRetirement: null });
        await removeJournal(locked);
        return { status: "retired", current, receipt: validated.receipt };
      }
    }
    await assertContextFiles(context);
    // Actual retirement revalidates the full layout in retireOwnedTarget.
    await assertLayout(context, false);
    if (locked.state.pendingRetirement) return await finishPendingRetirement(context, locked, callbacks, signal);
    if (!locked.journal) {
      if (current) await assertPinOnDisk(context, current);
      const orphan = (await readCandidates(context)).find((candidate) => !current || !equalPath(candidate.path, current.containerPath));
      if (orphan) return { status: "pending", current, sourcePath: orphan.path, notice: "An owned managed container has no journal; explicit manual reconciliation is required and no payload was removed." };
      return { status: "clean", current };
    }
    const journal = locked.journal;
    if (current && equalPath(current.containerPath, journal.containerPath)) {
      // A crash after the state.current write but before the journal completion is a
      // committed pin only when the journal exactly matches the fully verified pin.
      if (!journalMatchesPin(journal, current) || !["publishing", "pinned", "complete"].includes(journal.stage) ||
          (journal.stage !== "complete" && journal.predecessorPinId !== null))
        fail("state-mismatch", "Current pin does not exactly match a fully verified journal candidate");
      await assertPinOnDisk(context, current);
      await removeJournal(locked);
      return { status: "clean", current };
    }
    return await retireAbandonedCandidate(context, locked, callbacks, signal);
  } finally {
    locked.release();
  }
}
