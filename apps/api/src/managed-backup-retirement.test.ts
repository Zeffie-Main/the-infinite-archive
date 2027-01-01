import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedBackupRunContext } from "@mtg-tool/data";
import type { ManagedBackupEnrollmentStatus } from "@mtg-tool/shared";
import { expect, it } from "vitest";
import {
  type ManagedBackupDescriptor,
  resolveAutomaticManagedBackupContext,
  resolveManagedBackupRunContext,
} from "./managed-backup-retirement.js";

const root = join(tmpdir(), "mtg-tool-managed-backup-retirement");
const destination = join(root, "backups");
const trashRoot = join(root, "Project Trash");
const safeTrash = join(trashRoot, "SAFE TO DELETE");
const descriptor: ManagedBackupDescriptor = {
  enrollment: "managed-selection",
  selection: {
    format: "mtg-tool-application-selection-v1",
    path: join(root, "selection.json"),
    sha256: "a".repeat(64),
  },
  stateDirectory: join(root, ".selection.managed-backups"),
  destinationDirectory: destination,
  protectedFiles: [{ path: join(root, "checkpoint.json"), sha256: "b".repeat(64), role: "source" }],
};

function source(value: ManagedBackupDescriptor = descriptor) {
  return { getManagedBackupContext: async () => value };
}

function status(overrides: Partial<ManagedBackupEnrollmentStatus> = {}): {
  status(): Promise<ManagedBackupEnrollmentStatus>;
} {
  return {
    status: async () =>
      ({
        supported: true,
        enrolled: false,
        destinationDirectory: destination,
        quarantineRoot: safeTrash,
        ...overrides,
      }) as ManagedBackupEnrollmentStatus,
  };
}

it("resolves the configured folder locally with the drive's SAFE TO DELETE root", async () => {
  await expect(resolveAutomaticManagedBackupContext(destination, source(), status())).resolves.toEqual({
    ...descriptor,
    quarantineRoot: safeTrash,
  });
});

it("appends SAFE TO DELETE to a status root that predates D105", async () => {
  const legacy = trashRoot;
  await expect(
    resolveAutomaticManagedBackupContext(destination, source(), status({ quarantineRoot: legacy })),
  ).resolves.toMatchObject({ quarantineRoot: join(legacy, "SAFE TO DELETE") });
});

it("keeps the current selection when the saved enrollment names an older folder on the same drive", async () => {
  const oldFolder = join(root, "older-backups");
  await expect(
    resolveAutomaticManagedBackupContext(
      destination,
      source(),
      status({ enrolled: true, destinationDirectory: oldFolder }),
    ),
  ).resolves.toEqual({
    ...descriptor,
    quarantineRoot: safeTrash,
  });
});

it("does not adopt a different folder, an unsupported layout or a missing getter", async () => {
  await expect(resolveAutomaticManagedBackupContext(join(root, "other"), source(), status())).resolves.toBeUndefined();
  await expect(
    resolveAutomaticManagedBackupContext(destination, source(), status({ supported: false })),
  ).resolves.toBeUndefined();
  await expect(
    resolveAutomaticManagedBackupContext(destination, source(), status({ quarantineRoot: undefined })),
  ).resolves.toBeUndefined();
  await expect(resolveAutomaticManagedBackupContext(destination, {}, status())).resolves.toBeUndefined();
});

it.skipIf(process.platform !== "win32")("refuses a Trash root on another drive", async () => {
  await expect(
    resolveAutomaticManagedBackupContext(
      destination,
      source(),
      status({ quarantineRoot: "D:\\Project Trash\\SAFE TO DELETE" }),
    ),
  ).resolves.toBeUndefined();
});

it("rejects a destination the trusted descriptor does not bind", async () => {
  const other: ManagedBackupDescriptor = { ...descriptor, destinationDirectory: join(root, "other") };
  await expect(resolveAutomaticManagedBackupContext(destination, source(other), status())).resolves.toBeUndefined();
});

it("uses the enrolled context unchanged and refuses before any automatic fallback", async () => {
  const enrolled: ManagedBackupRunContext = {
    ...descriptor,
    quarantineRoot: safeTrash,
  };
  await expect(
    resolveManagedBackupRunContext(
      destination,
      { contextFor: async () => enrolled, status: status().status },
      source(),
    ),
  ).resolves.toEqual({ state: "resolved", context: enrolled, automatic: false });

  await expect(
    resolveManagedBackupRunContext(
      destination,
      {
        contextFor: async () => {
          throw new Error("The saved replacement setting predates folder identity checks.");
        },
        status: status().status,
      },
      source(),
    ),
  ).resolves.toEqual({
    state: "refused",
    reason: "The saved replacement setting predates folder identity checks.",
  });
});

it("bounds a refused reason to the shared 500-character message limit", async () => {
  const reason = "x".repeat(600);
  await expect(
    resolveManagedBackupRunContext(
      destination,
      {
        contextFor: async () => {
          throw new Error(reason);
        },
        status: status().status,
      },
      source(),
    ),
  ).resolves.toEqual({ state: "refused", reason: "x".repeat(500) });
});

it("falls back to automatic retirement only when nothing is enrolled for this folder", async () => {
  await expect(
    resolveManagedBackupRunContext(
      destination,
      { contextFor: async () => undefined, status: status().status },
      source(),
    ),
  ).resolves.toEqual({
    state: "resolved",
    context: {
      ...descriptor,
      quarantineRoot: safeTrash,
    },
    automatic: true,
  });
  await expect(
    resolveManagedBackupRunContext(destination, { contextFor: async () => undefined, status: status().status }),
  ).resolves.toEqual({ state: "none" });
});

it("tells a folder that could not be checked from a folder that does not exist yet", async () => {
  const enrollment = { contextFor: async () => undefined, status: status().status };
  const failing = {
    getManagedBackupContext: async (): Promise<ManagedBackupDescriptor> => {
      throw new Error("read failed");
    },
  };
  const existing = tmpdir();
  const unreadable = {
    state: "unreadable",
    reason: "The backup folder could not be checked, so no new backup was made and the old backup was kept.",
  };
  await expect(resolveManagedBackupRunContext(existing, enrollment, failing)).resolves.toEqual(unreadable);
  // The enrollment status reports its own failed read as a reason without a Trash root.
  await expect(
    resolveManagedBackupRunContext(
      existing,
      { ...enrollment, status: status({ quarantineRoot: undefined, reason: "read failed" }).status },
      source({ ...descriptor, destinationDirectory: existing }),
    ),
  ).resolves.toEqual(unreadable);
  await expect(resolveManagedBackupRunContext(join(root, "missing"), enrollment, failing)).resolves.toEqual({
    state: "none",
  });
});

it("uses the current status for the status route without caching it across calls", async () => {
  const current = await status().status();
  const enrollment = {
    contextFor: async () => undefined,
    status: async (): Promise<ManagedBackupEnrollmentStatus> => {
      throw new Error("unexpected second status read");
    },
  };
  await expect(resolveManagedBackupRunContext(destination, enrollment, source(), current)).resolves.toEqual({
    state: "resolved",
    context: { ...descriptor, quarantineRoot: safeTrash },
    automatic: true,
  });
  await expect(
    resolveManagedBackupRunContext(destination, enrollment, source(), { ...current, quarantineRoot: undefined }),
  ).resolves.toEqual({ state: "none" });
});
