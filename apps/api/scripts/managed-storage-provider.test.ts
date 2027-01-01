import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, parse, resolve } from "node:path";
import {
  type ManagedBackupStorageResult,
  managedBackupStorageScope,
} from "@mtg-tool/shared";
import type { ManagedBackupContext } from "../../../packages/data/scripts/catalog-managed-backup.js";
import { readManagedBackupStorageSummary } from "../../../packages/data/scripts/catalog-managed-backup-inventory-worker.js";
import { createStorageObservationController } from "../src/storage-observation.js";
import {
  createManagedBackupEnrollmentService,
  createManagedStorageObservationProvider,
  managedStorageLayout,
  type SelectedBackupDirectorySetter,
} from "./managed-storage-provider.js";

vi.mock("../../../packages/data/scripts/catalog-managed-backup-inventory-worker.js", () => ({
  readManagedBackupStorageSummary: vi.fn(),
}));

// Only the enrollment record's .pending write can fail; fixtures still write normally.
const fsFailure = vi.hoisted(() => ({ writeFile: undefined as NodeJS.ErrnoException | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fsFailure.writeFile && typeof args[0] === "string" && args[0].endsWith(".pending")) {
        // Like a real ENOSPC, the exclusive create succeeds and the write fails part-way.
        await actual.writeFile(args[0], "{", { flag: "wx" });
        throw fsFailure.writeFile;
      }
      return actual.writeFile(...args);
    },
  };
});

const summaryWorker = vi.mocked(readManagedBackupStorageSummary);

beforeEach(() => {
  summaryWorker.mockReset();
});

type Descriptor = Omit<ManagedBackupContext, "quarantineRoot">;
type Getter = () => Promise<Descriptor>;

// Fixtures must be absolute on the host that runs the tests; the provider
// validates them with that host's path rules.
const FIXTURES = resolve("fixtures");
const QUARANTINE_ROOT = join(FIXTURES, "Project Trash");
const SAFE_QUARANTINE_ROOT = join(QUARANTINE_ROOT, "SAFE TO DELETE");
const SELECTION_PATH = join(FIXTURES, "application-selection.json");
const STATE_DIRECTORY = join(FIXTURES, ".application-selection.json.managed-backups");
const BACKUPS = join(FIXTURES, "backups");
const CHECKPOINT = join(FIXTURES, "checkpoint.json");
const SIGNAL = new AbortController().signal;

function descriptor(overrides: Partial<Descriptor> = {}): Descriptor {
  return {
    enrollment: "managed-selection",
    selection: {
      format: "mtg-tool-application-selection-v1",
      path: SELECTION_PATH,
      sha256: "a".repeat(64),
    },
    stateDirectory: STATE_DIRECTORY,
    destinationDirectory: BACKUPS,
    protectedFiles: [{ path: CHECKPOINT, sha256: "b".repeat(64), role: "source" }],
    ...overrides,
  };
}

function selectedSetter(getter?: Getter): SelectedBackupDirectorySetter {
  const setter = (async () => undefined) as SelectedBackupDirectorySetter;
  if (getter) setter.getManagedBackupContext = getter;
  return setter;
}

function storageResult(marker = "a", categoryBytes = 4): ManagedBackupStorageResult {
  const category = { containers: 1, files: 2, directories: 3, bytes: categoryBytes };
  return {
    scope: managedBackupStorageScope,
    enrolled: true,
    observedAt: "2026-10-21T12:00:00.000Z",
    snapshotKey: marker.repeat(64),
    currentPinId: `pin-${marker}`,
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
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("managed storage observation provider", () => {
  it("stays unsupported without the exact trusted getter and touches nothing", async () => {
    const getQuarantineRoot = vi.fn(() => QUARANTINE_ROOT);
    const invalidGetter = Object.assign(async () => undefined, { getManagedBackupContext: "not-a-function" });

    expect(await createManagedStorageObservationProvider(undefined)).toBeUndefined();
    expect(await createManagedStorageObservationProvider(undefined, { getQuarantineRoot })).toBeUndefined();
    expect(await createManagedStorageObservationProvider(selectedSetter(), { getQuarantineRoot })).toBeUndefined();
    expect(
      await createManagedStorageObservationProvider(
        invalidGetter as unknown as SelectedBackupDirectorySetter,
        { getQuarantineRoot },
      ),
    ).toBeUndefined();

    expect(getQuarantineRoot).not.toHaveBeenCalled();
    expect(summaryWorker).not.toHaveBeenCalled();
  });

  it("forwards a clone with only the trusted quarantine root", async () => {
    const current = descriptor();
    const descriptorGetter = vi.fn(async () => current);
    const getQuarantineRoot = vi.fn(() => QUARANTINE_ROOT);
    const summary = storageResult();
    summaryWorker.mockResolvedValue(summary);

    const provider = await createManagedStorageObservationProvider(selectedSetter(descriptorGetter), {
      getQuarantineRoot,
    });
    expect(provider).toBeTypeOf("function");
    // Creation does no OS/filesystem work: the root is derived per destination
    // only when a job starts, after the trusted descriptor is read.
    expect(getQuarantineRoot).not.toHaveBeenCalled();
    expect(descriptorGetter).not.toHaveBeenCalled();
    expect(summaryWorker).not.toHaveBeenCalled();

    await expect(provider!(SIGNAL)).resolves.toBe(summary);
    expect(descriptorGetter).toHaveBeenCalledTimes(1);
    expect(getQuarantineRoot).toHaveBeenCalledWith(current.destinationDirectory);
    expect(summaryWorker).toHaveBeenCalledTimes(1);

    const [context, options] = summaryWorker.mock.calls[0]!;
    expect(context).toEqual({ ...current, quarantineRoot: SAFE_QUARANTINE_ROOT });
    expect(context).not.toBe(current);
    expect(options).toEqual({ signal: SIGNAL });
    expect(Object.keys(context).sort()).toEqual([...Object.keys(current), "quarantineRoot"].sort());

    current.destinationDirectory = join(FIXTURES, "mutated");
    current.protectedFiles[0]!.path = join(FIXTURES, "mutated.json");
    expect(context.destinationDirectory).toBe(BACKUPS);
    expect(context.protectedFiles[0]!.path).toBe(CHECKPOINT);
  });

  it("uses the getter captured at creation even if the setter property changes", async () => {
    const launched = descriptor({ destinationDirectory: join(FIXTURES, "launched") });
    const replacement = descriptor({ destinationDirectory: join(FIXTURES, "replacement") });
    const setter = selectedSetter(async () => launched);
    const provider = await createManagedStorageObservationProvider(setter, {
      getQuarantineRoot: () => QUARANTINE_ROOT,
    });
    setter.getManagedBackupContext = async () => replacement;
    summaryWorker.mockResolvedValue(storageResult());

    await provider!(SIGNAL);

    expect(summaryWorker.mock.calls[0]![0].destinationDirectory).toBe(launched.destinationDirectory);
  });

  it("reads the current descriptor and resolves the destination root for each job", async () => {
    const first = join(FIXTURES, "first");
    const second = join(FIXTURES, "second");
    const firstTrash = join(FIXTURES, "first-trash");
    const secondTrash = join(FIXTURES, "second-trash");
    let current = descriptor({ destinationDirectory: first });
    const descriptorGetter = vi.fn(async () => current);
    const getQuarantineRoot = vi.fn((destination: string) => (destination === first ? firstTrash : secondTrash));
    const provider = await createManagedStorageObservationProvider(selectedSetter(descriptorGetter), {
      getQuarantineRoot,
    });
    summaryWorker.mockResolvedValueOnce(storageResult("a")).mockResolvedValueOnce(storageResult("b"));

    await provider!(SIGNAL);
    current = descriptor({ destinationDirectory: second });
    await provider!(SIGNAL);

    expect(descriptorGetter).toHaveBeenCalledTimes(2);
    expect(getQuarantineRoot).toHaveBeenCalledTimes(2);
    expect(getQuarantineRoot.mock.calls.map(([destination]) => destination)).toEqual([first, second]);
    expect(summaryWorker.mock.calls[0]![0]).toMatchObject({
      destinationDirectory: first,
      quarantineRoot: join(firstTrash, "SAFE TO DELETE"),
    });
    expect(summaryWorker.mock.calls[1]![0]).toMatchObject({
      destinationDirectory: second,
      quarantineRoot: join(secondTrash, "SAFE TO DELETE"),
    });
  });

  it("reports a new backup total after the selected folder changes", async () => {
    const first = join(FIXTURES, "first");
    const second = join(FIXTURES, "second");
    let current = descriptor({ destinationDirectory: first });
    const provider = await createManagedStorageObservationProvider(selectedSetter(async () => current), {
      getQuarantineRoot: () => QUARANTINE_ROOT,
    });
    // Four categories of 4 bytes for the first folder, 9 bytes for the second.
    summaryWorker.mockResolvedValueOnce(storageResult("a", 4)).mockResolvedValueOnce(storageResult("b", 9));
    const layout = managedStorageLayout({
      userStorePath: join(FIXTURES, "store", "user.sqlite"),
      mediaDirectory: join(FIXTURES, "media"),
    });
    const controller = createStorageObservationController(provider!, () => new Date("2026-10-21T12:00:00.000Z"), layout);

    controller.start();
    await controller.task;
    expect(controller.status).toMatchObject({
      supported: true,
      observation: { state: "succeeded", result: { diskUse: { kinds: { backups: 16 } } } },
    });

    current = descriptor({ destinationDirectory: second });
    controller.start();
    await controller.task;
    expect(controller.status).toMatchObject({
      supported: true,
      observation: { state: "succeeded", result: { diskUse: { kinds: { backups: 36 } } } },
    });
    expect(summaryWorker.mock.calls.map(([context]) => context.destinationDirectory)).toEqual([first, second]);
  });

  it("reports the folder it reads so the layout follows the current selection", async () => {
    const first = join(FIXTURES, "first");
    const second = join(FIXTURES, "second");
    let current = descriptor({ destinationDirectory: first });
    let selected: string | null = null;
    const provider = await createManagedStorageObservationProvider(selectedSetter(async () => current), {
      getQuarantineRoot: () => QUARANTINE_ROOT,
      onSelectedBackupDirectory: (directory) => {
        selected = directory;
      },
    });
    summaryWorker.mockResolvedValue(storageResult());
    const layout = managedStorageLayout({
      userStorePath: join(FIXTURES, "store", "user.sqlite"),
      mediaDirectory: join(FIXTURES, "media"),
      currentBackupDirectory: () => selected,
    });

    expect(selected).toBeNull();
    await provider!(SIGNAL);
    expect(selected).toBe(first);
    expect(layout.currentBackupDirectory?.()).toBe(first);

    current = descriptor({ destinationDirectory: second });
    await provider!(SIGNAL);
    expect(selected).toBe(second);
    expect(layout.currentBackupDirectory?.()).toBe(second);
  });

  it("rejects before reading the descriptor when already aborted", async () => {
    const descriptorGetter = vi.fn(async () => descriptor());
    const provider = await createManagedStorageObservationProvider(selectedSetter(descriptorGetter), {
      getQuarantineRoot: () => QUARANTINE_ROOT,
    });
    const controller = new AbortController();
    const reason = new Error("cancelled before descriptor read");
    controller.abort(reason);

    await expect(provider!(controller.signal)).rejects.toBe(reason);
    expect(descriptorGetter).not.toHaveBeenCalled();
    expect(summaryWorker).not.toHaveBeenCalled();
  });

  it("rejects after the descriptor resolves when cancellation arrived while reading", async () => {
    const gate = deferred<Descriptor>();
    const descriptorGetter = vi.fn(() => gate.promise);
    const provider = await createManagedStorageObservationProvider(selectedSetter(descriptorGetter), {
      getQuarantineRoot: () => QUARANTINE_ROOT,
    });
    const controller = new AbortController();
    const reason = new Error("cancelled after descriptor read");
    const observation = provider!(controller.signal);
    controller.abort(reason);
    gate.resolve(descriptor());

    await expect(observation).rejects.toBe(reason);
    expect(descriptorGetter).toHaveBeenCalledTimes(1);
    expect(summaryWorker).not.toHaveBeenCalled();
  });

  it("propagates a descriptor getter failure without starting work", async () => {
    const failure = new Error("Application selection config changed externally");
    const provider = await createManagedStorageObservationProvider(
      selectedSetter(async () => {
        throw failure;
      }),
      { getQuarantineRoot: () => QUARANTINE_ROOT },
    );

    await expect(provider!(SIGNAL)).rejects.toBe(failure);
    expect(summaryWorker).not.toHaveBeenCalled();
  });

  it("reports an honest job failure when the trusted root cannot be resolved", async () => {
    const failure = new Error("Desktop unavailable");
    const provider = await createManagedStorageObservationProvider(selectedSetter(async () => descriptor()), {
      getQuarantineRoot: () => {
        throw failure;
      },
    });

    const error = await provider!(SIGNAL).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("trusted quarantine root");
    expect((error as Error).cause).toBe(failure);
    expect(summaryWorker).not.toHaveBeenCalled();
  });
});

it("derives the app-storage layout from the trusted selected paths", () => {
  const userStorePath = join(FIXTURES, "store", "user.sqlite");
  expect(
    managedStorageLayout({
      userStorePath,
      mediaDirectory: join(FIXTURES, "media"),
    }),
  ).toEqual({
    userStore: userStorePath,
    catalogComponents: join(FIXTURES, "store", "components"),
    media: join(FIXTURES, "media"),
    rulesStaging: join(FIXTURES, "store", "rules-data-staging"),
    storeRoot: join(FIXTURES, "store"),
    driveRoot: parse(userStorePath).root,
  });
  const currentBackupDirectory = () => null;
  expect(
    managedStorageLayout({
      userStorePath,
      mediaDirectory: join(FIXTURES, "media"),
      currentBackupDirectory,
    }).currentBackupDirectory,
  ).toBe(currentBackupDirectory);
});

async function enrollmentFixture() {
  const root = await mkdtemp(join(tmpdir(), "mtg-tool-enrollment-write-"));
  const selectionPath = join(root, "selection.json");
  const stateDirectory = join(root, "state");
  const destinationDirectory = join(root, "destination");
  await mkdir(stateDirectory);
  await mkdir(destinationDirectory);
  await writeFile(selectionPath, "{}\n");
  const descriptor: Omit<ManagedBackupContext, "quarantineRoot"> = {
    enrollment: "managed-selection",
    selection: { format: "mtg-tool-application-selection-v1", path: selectionPath, sha256: "a".repeat(64) },
    stateDirectory,
    destinationDirectory,
    protectedFiles: [],
  };
  const service = createManagedBackupEnrollmentService(selectedSetter(async () => descriptor), {
    resolveQuarantineRoot: () => join(root, "trash"),
    now: () => new Date("2026-12-01T12:00:00.000Z"),
  });
  if (!service) throw new Error("Trusted enrollment service was not created");
  return { root, service, recordPath: join(root, `.${basename(selectionPath)}.managed-backup-enrollment.json`) };
}

// Protects #820: a failed .pending write must not leave a stray file or change the saved record.
async function expectFailedWriteLeavesNoPending(failure: NodeJS.ErrnoException) {
  const fixture = await enrollmentFixture();
  try {
    await fixture.service.enroll();
    const before = await readFile(fixture.recordPath);
    fsFailure.writeFile = failure;
    await expect(fixture.service.setAutoBackup(true)).rejects.toBe(failure);
    expect(await readFile(fixture.recordPath)).toEqual(before);
    expect((await readdir(fixture.root)).filter((name) => name.endsWith(".pending"))).toEqual([]);
  } finally {
    fsFailure.writeFile = undefined;
    await rm(fixture.root, { recursive: true, force: true });
  }
}

it("leaves the old record unchanged and no .pending file when the disk is full", async () => {
  await expectFailedWriteLeavesNoPending(
    Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
  );
});

it("leaves no .pending file for a non-ENOSPC write failure", async () => {
  await expectFailedWriteLeavesNoPending(Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }));
});
