import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import {
  createApplicationSelection,
  createApplicationSelectionBackupDirectorySetter,
  dataDirectory,
  publishApplicationSelection,
  readApplicationSelection,
  selectedServerArguments,
  selectionPath,
  writeApplicationSelection,
} from "./application-selection.mjs";
import { artifactStatus, beginArtifact, finishArtifact, maintainArtifacts, projectRoot } from "./artifacts.mjs";

const fixtureParent = join(projectRoot, ".local", "managed-artifacts");
const lifecycle = {
  ownerTicket: "D101",
  producer: "scripts/application-selection.test.mjs",
  purpose: "Authored application-selection test fixture",
  byteBudget: 8 * 1024 * 1024,
  releaseWhen: "producer-closed",
};

async function assertFixtureQuarantined(artifact) {
  const registry = await artifactStatus(projectRoot);
  const entry = registry.entries.find((candidate) => candidate.id === artifact.id);
  assert.equal(entry?.state, "quarantined", "Fixture registry entry must be quarantined");
  assert.equal(entry?.destination, entry?.disposition?.currentPath);
  assert(entry?.batch, "Fixture registry entry must have a batch");
  await assert.rejects(lstat(artifact.path), { code: "ENOENT" });
  assert.equal((await lstat(entry.destination)).isDirectory(), true);
  const manifest = JSON.parse(await readFile(join(entry.batch, "manifest.json"), "utf8"));
  const receipt = manifest.entries.find((candidate) => candidate.id === artifact.id);
  assert.equal(receipt?.id, artifact.id);
  assert.equal(receipt?.seal, entry.seal);
  assert.equal(receipt?.destination, entry.destination);
  assert.equal(receipt?.decision, "SAFE TO DELETE");
  assert.equal(receipt?.state, "quarantined");
}

async function withManagedFixture(name, run, { independentMaintenance = false } = {}) {
  await mkdir(fixtureParent, { recursive: true });
  const artifact = await beginArtifact({
    root: projectRoot,
    path: join(fixtureParent, `${name}-${randomUUID()}`),
    kind: "verification",
    group: "D101-application-selection-test",
    lifecycle,
  });
  let passed = false;
  try {
    await run(artifact.path);
    passed = true;
  } finally {
    await finishArtifact(projectRoot, artifact.id, passed ? "passed" : "failed");
    if (independentMaintenance) await maintainArtifacts(projectRoot, () => {});
    const maintenance = await maintainArtifacts(projectRoot, () => {});
    assert.equal(maintenance.error, undefined);
    const disposition = maintenance.results?.find((entry) => entry.id === artifact.id);
    assert.notEqual(disposition?.action, "blocked", `Fixture disposition must not be blocked: ${disposition?.reason}`);
    await assertFixtureQuarantined(artifact);
  }
}

const selectionFormat = "mtg-tool-application-selection-v1";
const hashBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("resolves the selection and every data path from MTG_TOOL_DATA_ROOT", async () => {
  const root = await mkdtemp(join(tmpdir(), "mtg-data-root-"));
  try {
    const checkout = join(root, "checkout");
    await mkdir(checkout);
    const dataRoot = join(root, "data");
    await mkdir(dataRoot);
    // Unset: exactly the checkout's .local, as before the variable existed.
    assert.equal(dataDirectory(checkout, {}), join(checkout, ".local"));
    assert.equal(selectionPath(checkout, {}), join(checkout, ".local", "application-selection.json"));
    // Set: under the configured absolute root, and the explicit selection still wins.
    assert.equal(dataDirectory(checkout, { MTG_TOOL_DATA_ROOT: dataRoot }), dataRoot);
    assert.equal(
      selectionPath(checkout, { MTG_TOOL_DATA_ROOT: dataRoot }),
      join(dataRoot, "application-selection.json"),
    );
    const explicit = join(root, "explicit-selection.json");
    assert.equal(
      selectionPath(checkout, { MTG_TOOL_DATA_ROOT: dataRoot, MTG_TOOL_APPLICATION_SELECTION: explicit }),
      explicit,
    );
    assert.deepEqual(await readdir(checkout), []);
    assert.deepEqual(await readdir(dataRoot), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a relative or parentless MTG_TOOL_DATA_ROOT without writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "mtg-data-root-"));
  try {
    assert.throws(
      () => dataDirectory(root, { MTG_TOOL_DATA_ROOT: "relative-data" }),
      /MTG_TOOL_DATA_ROOT must be an absolute path/u,
    );
    const missingParent = join(root, "missing", "data");
    assert.throws(
      () => dataDirectory(root, { MTG_TOOL_DATA_ROOT: missingParent }),
      /MTG_TOOL_DATA_ROOT parent directory does not exist/u,
    );
    // The refusal still happens when an explicit selection would otherwise win.
    assert.throws(
      () =>
        selectionPath(root, {
          MTG_TOOL_DATA_ROOT: "relative-data",
          MTG_TOOL_APPLICATION_SELECTION: join(root, "s.json"),
        }),
      /MTG_TOOL_DATA_ROOT must be an absolute path/u,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function managedSelectionFixture(root, name) {
  const directory = join(root, name);
  const checkpoint = join(directory, "checkpoint.json");
  const refresh = join(directory, "refresh.json");
  const rules = join(directory, "rules.json");
  const configuration = join(directory, "selection.json");
  const first = join(directory, "backups-first");
  const second = join(directory, "backups-second");
  await mkdir(first, { recursive: true });
  await mkdir(second, { recursive: true });
  await writeFile(checkpoint, "reviewed checkpoint");
  await writeFile(refresh, "reviewed refresh");
  await writeFile(rules, "reviewed rules");
  const checkpointSha256 = hashBytes(await readFile(checkpoint));
  const refreshSha256 = hashBytes(await readFile(refresh));
  const rulesSha256 = hashBytes(await readFile(rules));
  const selection = {
    format: selectionFormat,
    checkpoint: { path: checkpoint, sha256: checkpointSha256 },
    backupDirectory: first,
    mediaDirectory: join(directory, "media"),
    refreshConfiguration: { path: refresh, sha256: refreshSha256 },
    rulesConfiguration: { path: rules, sha256: rulesSha256 },
  };
  await writeFile(configuration, JSON.stringify(selection));
  const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
  const setter = await createApplicationSelectionBackupDirectorySetter({
    repoRoot: root,
    environment,
    checkpoint,
    checkpointSha256,
    initialBackupDirectory: first,
  });
  assert.equal(typeof setter, "function");
  return {
    directory,
    checkpoint,
    refresh,
    rules,
    configuration,
    first,
    second,
    selection,
    environment,
    setter,
  };
}

function expectedManagedContext(fixture, selection, sha256) {
  return {
    enrollment: "managed-selection",
    selection: { format: selectionFormat, path: fixture.configuration, sha256 },
    stateDirectory: join(fixture.directory, `.${basename(fixture.configuration)}.managed-backups`),
    destinationDirectory: selection.backupDirectory,
    protectedFiles: [
      { path: fixture.checkpoint, sha256: selection.checkpoint.sha256, role: "source" },
      { path: fixture.refresh, sha256: selection.refreshConfiguration.sha256, role: "config" },
      { path: fixture.rules, sha256: selection.rulesConfiguration.sha256, role: "config" },
    ],
  };
}

test("persisted selection refuses tampering and incomplete configuration; explicit fixtures remain isolated", async () => {
  await withManagedFixture(
    "selection-tampering",
    async (root) => {
      assert.equal(await readApplicationSelection(root, {}), undefined);
      const checkpoint = join(root, "checkpoint.json");
      await writeFile(checkpoint, "reviewed checkpoint");
      const configuration = join(root, "selection.json");
      const pin = createHash("sha256")
        .update(await readFile(checkpoint))
        .digest("hex");
      const selection = {
        format: "mtg-tool-application-selection-v1",
        checkpoint: { path: checkpoint, sha256: pin },
        backupDirectory: join(root, "backups"),
        mediaDirectory: join(root, "media"),
      };
      const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
      await assert.rejects(readApplicationSelection(root, environment), /ENOENT/u);
      await writeFile(configuration, JSON.stringify(selection));
      assert.deepEqual(await readApplicationSelection(root, environment), selection);
      assert.deepEqual(selectedServerArguments(root, selection, 4310).slice(1), [
        checkpoint,
        pin,
        selection.backupDirectory,
        selection.mediaDirectory,
        "4310",
      ]);
      const rules = { path: checkpoint, sha256: pin };
      assert.deepEqual(selectedServerArguments(root, { ...selection, rulesConfiguration: rules }, 4310).slice(-4), [
        "-",
        "-",
        checkpoint,
        pin,
      ]);
      assert.throws(() => selectedServerArguments(root, selection, 0), /Invalid API port/u);
      await writeFile(
        configuration,
        JSON.stringify({ ...selection, checkpoint: { path: "relative.json", sha256: pin } }),
      );
      await assert.rejects(readApplicationSelection(root, environment), /absolute/u);
      await writeFile(configuration, JSON.stringify({ ...selection, refreshConfiguration: { path: checkpoint } }));
      await assert.rejects(readApplicationSelection(root, environment), /Incomplete/u);
      await writeFile(configuration, JSON.stringify({ ...selection, extra: true }));
      await assert.rejects(readApplicationSelection(root, environment), /Unknown/u);
      await writeFile(configuration, JSON.stringify(selection));
      await writeFile(checkpoint, "changed checkpoint");
      await assert.rejects(readApplicationSelection(root, environment), /hash changed/u);
      assert.equal(
        await readApplicationSelection(root, { ...environment, MTG_TOOL_DATABASE_PATH: join(root, "fixture.sqlite") }),
        undefined,
      );
    },
    { independentMaintenance: true },
  );
});

test("persists only the exact launched selection backup directory with an atomic CAS", async () => {
  await withManagedFixture("selection-persist", async (root) => {
    const checkpoint = join(root, "checkpoint.json");
    const rules = join(root, "rules.json");
    const configuration = join(root, "selection.json");
    const first = join(root, "backups-first");
    const second = join(root, "backups-second");
    await mkdir(first);
    await mkdir(second);
    await writeFile(checkpoint, "reviewed checkpoint");
    await writeFile(rules, "reviewed rules");
    const checkpointSha256 = createHash("sha256")
      .update(await readFile(checkpoint))
      .digest("hex");
    const rulesSha256 = createHash("sha256")
      .update(await readFile(rules))
      .digest("hex");
    const selection = {
      format: "mtg-tool-application-selection-v1",
      checkpoint: { path: checkpoint, sha256: checkpointSha256 },
      backupDirectory: first,
      mediaDirectory: join(root, "media"),
      refreshConfiguration: { path: rules, sha256: rulesSha256 },
    };
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    await writeFile(configuration, JSON.stringify(selection));
    const setter = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment,
      checkpoint,
      checkpointSha256,
      initialBackupDirectory: first,
    });
    assert.equal(typeof setter, "function");
    const before = await readFile(configuration);
    await setter(first);
    assert.deepEqual(await readFile(configuration), before, "Same folder must be a no-op");
    await setter(second);
    const updated = JSON.parse((await readFile(configuration)).toString("utf8"));
    assert.deepEqual(updated, { ...selection, backupDirectory: second });
    assert.deepEqual(await readApplicationSelection(root, environment), updated);
    assert.equal(selectedServerArguments(root, updated, 4310)[3], second);

    const tampered = { ...updated, mediaDirectory: join(root, "other-media") };
    await writeFile(configuration, JSON.stringify(tampered));
    await assert.rejects(setter(first), /changed externally/u);
    assert.deepEqual(JSON.parse((await readFile(configuration)).toString("utf8")), tampered);

    const unsupported = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment,
      checkpoint,
      checkpointSha256,
      initialBackupDirectory: first,
    });
    assert.equal(unsupported, undefined);
    assert.equal(
      await createApplicationSelectionBackupDirectorySetter({
        repoRoot: root,
        environment: { MTG_TOOL_APPLICATION_SELECTION: join(root, "absent.json") },
        checkpoint,
        checkpointSha256,
        initialBackupDirectory: first,
      }),
      undefined,
    );
  });
});

test("refuses linked backup directories and keeps the selection unchanged on validation failure", async () => {
  await withManagedFixture("selection-linked", async (root) => {
    const checkpoint = join(root, "checkpoint.json");
    const configuration = join(root, "selection.json");
    const backup = join(root, "backups");
    const linked = join(root, "linked-backups");
    await mkdir(backup);
    await writeFile(checkpoint, "reviewed checkpoint");
    const checkpointSha256 = createHash("sha256")
      .update(await readFile(checkpoint))
      .digest("hex");
    const selection = {
      format: "mtg-tool-application-selection-v1",
      checkpoint: { path: checkpoint, sha256: checkpointSha256 },
      backupDirectory: backup,
      mediaDirectory: join(root, "media"),
    };
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    await writeFile(configuration, JSON.stringify(selection));
    const setter = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment,
      checkpoint,
      checkpointSha256,
      initialBackupDirectory: backup,
    });
    assert.equal(typeof setter, "function");
    await symlink(backup, linked, process.platform === "win32" ? "junction" : "dir");
    try {
      await assert.rejects(setter(linked), /plain local directory|traverses a link/u);
    } finally {
      await unlink(linked);
    }
    await assert.rejects(setter(join(root, "missing-backups")), /plain local directory|ENOENT/u);
    assert.deepEqual(await readApplicationSelection(root, environment), selection);
  });
});

test("managed context is stable and advances after a legitimate folder change", async () => {
  await withManagedFixture("selection-managed-context", async (root) => {
    const fixture = await managedSelectionFixture(root, "selection");
    const stateDirectory = join(fixture.directory, `.${basename(fixture.configuration)}.managed-backups`);
    await assert.rejects(lstat(stateDirectory), { code: "ENOENT" });

    const firstBytes = await readFile(fixture.configuration);
    const firstContext = await fixture.setter.getManagedBackupContext();
    assert.deepEqual(firstContext, expectedManagedContext(fixture, fixture.selection, hashBytes(firstBytes)));
    assert.equal(firstContext.selection.path, fixture.configuration);
    assert.equal(fixture.setter.selectionPath, fixture.configuration);
    assert.equal(firstContext.destinationDirectory, fixture.first);
    assert.deepEqual(
      firstContext.protectedFiles.map(({ role }) => role),
      ["source", "config", "config"],
    );
    await assert.rejects(lstat(stateDirectory), { code: "ENOENT" });
    assert.deepEqual(await readFile(fixture.configuration), firstBytes);

    firstContext.destinationDirectory = "caller mutation";
    assert.equal((await fixture.setter.getManagedBackupContext()).destinationDirectory, fixture.first);

    await fixture.setter(fixture.second);
    const updatedBytes = await readFile(fixture.configuration);
    const updatedSelection = JSON.parse(updatedBytes.toString("utf8"));
    const updatedContext = await fixture.setter.getManagedBackupContext();
    assert.deepEqual(updatedContext, expectedManagedContext(fixture, updatedSelection, hashBytes(updatedBytes)));
    assert.equal(updatedContext.selection.sha256, hashBytes(updatedBytes));
    assert.notEqual(updatedContext.selection.sha256, firstContext.selection.sha256);
    assert.equal(updatedContext.destinationDirectory, fixture.second);
    assert.equal(updatedContext.stateDirectory, stateDirectory);
    await assert.rejects(lstat(stateDirectory), { code: "ENOENT" });

    await fixture.setter(fixture.second);
    assert.deepEqual(await fixture.setter.getManagedBackupContext(), updatedContext);
  });
});

test("overlapping reads agree, a write between reads runs alone in order, and a failure does not block the next", async () => {
  await withManagedFixture("selection-overlap", async (root) => {
    const { setter, first, second, configuration } = await managedSelectionFixture(root, "selection");
    const reads = await Promise.all(Array.from({ length: 10 }, () => setter.getManagedBackupContext()));
    for (const read of reads) assert.deepEqual(read, reads[0]);

    const finished = [];
    const track = (name, work) => work.finally(() => finished.push(name));
    const [before, , after] = await Promise.all([
      track("read before", setter.getManagedBackupContext()),
      track("write", setter(second)),
      track("read after", setter.getManagedBackupContext()),
    ]);
    assert.deepEqual(finished, ["read before", "write", "read after"]);
    assert.equal(before.destinationDirectory, first);
    assert.equal(after.destinationDirectory, second);
    assert.equal(after.selection.sha256, hashBytes(await readFile(configuration)));

    const [failed, next] = await Promise.allSettled([
      setter(join(root, "missing-backups")),
      setter.getManagedBackupContext(),
    ]);
    assert.equal(failed.status, "rejected");
    assert.deepEqual(next.value, after);
  });
});

test("managed context reads a read-only selection root without creating state or payload", async () => {
  await withManagedFixture("selection-managed-readonly", async (root) => {
    const fixture = await managedSelectionFixture(root, "selection");
    const stateDirectory = join(fixture.directory, `.${basename(fixture.configuration)}.managed-backups`);
    const before = (await readdir(root, { recursive: true })).sort();
    const files = [fixture.checkpoint, fixture.refresh, fixture.rules, fixture.configuration];
    const directories = [fixture.directory, root];
    try {
      for (const file of files) await chmod(file, 0o444);
      for (const directory of directories) await chmod(directory, 0o555);
      const selectionBytes = await readFile(fixture.configuration);
      assert.deepEqual(
        await fixture.setter.getManagedBackupContext(),
        expectedManagedContext(fixture, fixture.selection, hashBytes(selectionBytes)),
      );
      assert.deepEqual(await readFile(fixture.configuration), selectionBytes);
      await assert.rejects(lstat(stateDirectory), { code: "ENOENT" });
    } finally {
      for (const directory of directories) await chmod(directory, 0o755).catch(() => {});
      for (const file of files) await chmod(file, 0o644).catch(() => {});
    }
    assert.deepEqual((await readdir(root, { recursive: true })).sort(), before);
    await assert.rejects(lstat(stateDirectory), { code: "ENOENT" });
  });
});

test("managed context refuses external selection, source, and configuration changes", async () => {
  await withManagedFixture("selection-managed-external", async (root) => {
    const identityFixture = await managedSelectionFixture(root, "identity");
    const replacement = join(identityFixture.directory, "replacement.json");
    await writeFile(replacement, JSON.stringify(identityFixture.selection));
    await rename(replacement, identityFixture.configuration);
    await assert.rejects(identityFixture.setter.getManagedBackupContext(), /changed externally/u);

    const bytesFixture = await managedSelectionFixture(root, "bytes");
    await writeFile(
      bytesFixture.configuration,
      JSON.stringify({ ...bytesFixture.selection, mediaDirectory: join(bytesFixture.directory, "other-media") }),
    );
    await assert.rejects(bytesFixture.setter.getManagedBackupContext(), /changed externally/u);

    const sourceFixture = await managedSelectionFixture(root, "source");
    await writeFile(sourceFixture.checkpoint, "changed checkpoint");
    await assert.rejects(sourceFixture.setter.getManagedBackupContext(), /input hash changed/u);

    const configFixture = await managedSelectionFixture(root, "config");
    await writeFile(configFixture.rules, "changed rules");
    await assert.rejects(configFixture.setter.getManagedBackupContext(), /input hash changed/u);
  });
});

test("managed context is absent without a valid persisted-selection setter", async () => {
  await withManagedFixture("selection-managed-unsupported", async (root) => {
    const checkpoint = join(root, "checkpoint.json");
    await writeFile(checkpoint, "reviewed checkpoint");
    const checkpointSha256 = hashBytes(await readFile(checkpoint));
    const missing = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment: { MTG_TOOL_APPLICATION_SELECTION: join(root, "absent.json") },
      checkpoint,
      checkpointSha256,
      initialBackupDirectory: join(root, "backups"),
    });
    assert.equal(missing, undefined);
    assert.equal(missing?.getManagedBackupContext, undefined);

    const combined = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment: { MTG_TOOL_DATABASE_PATH: join(root, "fixture.sqlite") },
      checkpoint,
      checkpointSha256,
      initialBackupDirectory: join(root, "backups"),
    });
    assert.equal(combined, undefined);
  });
});

test("switches application selection to a new store and back without touching either store", async () => {
  await withManagedFixture("selection-switch", async (root) => {
    const oldStoreDirectory = join(root, "old-store");
    const newStoreDirectory = join(root, "new-store");
    await mkdir(oldStoreDirectory);
    await mkdir(newStoreDirectory);
    const oldStore = join(oldStoreDirectory, "old-store.sqlite");
    const newStore = join(newStoreDirectory, "new-store.sqlite");
    await writeFile(oldStore, "old store bytes");
    await writeFile(newStore, "new store bytes");
    const oldCheckpoint = join(oldStoreDirectory, "initialization.json");
    const newCheckpoint = join(newStoreDirectory, "initialization.json");
    await writeFile(oldCheckpoint, JSON.stringify({ controlFormat: "composition-facts-physical-allocations-v2" }));
    await writeFile(
      newCheckpoint,
      JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
    );
    const oldBackup = join(oldStoreDirectory, "backups");
    const newBackup = join(newStoreDirectory, "backups");
    const oldMedia = join(oldStoreDirectory, "media");
    const newMedia = join(newStoreDirectory, "media");
    for (const directory of [oldBackup, newBackup, oldMedia, newMedia]) await mkdir(directory);

    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    const oldSelection = {
      format: selectionFormat,
      checkpoint: { path: oldCheckpoint, sha256: hashBytes(await readFile(oldCheckpoint)) },
      backupDirectory: oldBackup,
      mediaDirectory: oldMedia,
    };
    const newSelection = {
      format: selectionFormat,
      checkpoint: { path: newCheckpoint, sha256: hashBytes(await readFile(newCheckpoint)) },
      backupDirectory: newBackup,
      mediaDirectory: newMedia,
    };

    // An old-ledger selection remains readable so the running app can start and be switched.
    await writeFile(configuration, JSON.stringify(oldSelection));
    assert.deepEqual(await readApplicationSelection(root, environment), oldSelection);
    const oldBytes = await readFile(oldStore);
    await writeApplicationSelection(root, newSelection, environment);
    assert.deepEqual(await readApplicationSelection(root, environment), newSelection);
    assert.deepEqual(await readFile(oldStore), oldBytes, "Switching selection changed the old store");

    const nestedBackup = join(newBackup, "nested");
    await mkdir(nestedBackup);
    await assert.rejects(
      writeApplicationSelection(root, { ...newSelection, backupDirectory: nestedBackup }, environment),
      /outside the current/u,
    );
    const nestedMedia = join(newBackup, "media");
    await mkdir(nestedMedia);
    await assert.rejects(
      writeApplicationSelection(root, { ...newSelection, mediaDirectory: nestedMedia }, environment),
      /backup and media directories must not overlap/u,
    );
    const checkpointAdjacent = join(newStoreDirectory, "checkpoint-adjacent");
    await mkdir(checkpointAdjacent);
    await assert.rejects(
      writeApplicationSelection(root, { ...newSelection, backupDirectory: checkpointAdjacent }, environment),
      /current checkpointDirectory/u,
    );
    await assert.rejects(
      writeApplicationSelection(root, { ...newSelection, backupDirectory: join(root, "missing-backups") }, environment),
      /ENOENT/u,
    );
    assert.deepEqual(await readApplicationSelection(root, environment), newSelection);

    // Back-switch to the old ledger store remains the fallback path.
    await writeApplicationSelection(root, oldSelection, environment);
    assert.deepEqual(await readApplicationSelection(root, environment), oldSelection);
    assert.deepEqual(await readFile(oldStore), oldBytes, "Back-switch changed the old store");
    assert.deepEqual(await readFile(newStore), Buffer.from("new store bytes"));

    // A brand-new selection cannot adopt a retired store format.
    const freshConfiguration = join(root, "fresh-selection.json");
    await assert.rejects(
      writeApplicationSelection(root, oldSelection, { MTG_TOOL_APPLICATION_SELECTION: freshConfiguration }),
      /older format.*new empty store/u,
    );
    await assert.rejects(lstat(freshConfiguration), { code: "ENOENT" });
  });
});

test("first publication creates once and never replaces a concurrent selection", async () => {
  await withManagedFixture("selection-first-publication", async (root) => {
    const store = join(root, "store");
    await mkdir(store);
    const checkpoint = join(store, "initialization.json");
    await writeFile(
      checkpoint,
      JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
    );
    const backup = join(store, "backups");
    const media = join(store, "media");
    await mkdir(backup);
    await mkdir(media);
    const environment = { MTG_TOOL_APPLICATION_SELECTION: join(root, "selection.json") };
    const selection = {
      format: selectionFormat,
      checkpoint: { path: checkpoint, sha256: hashBytes(await readFile(checkpoint)) },
      backupDirectory: backup,
      mediaDirectory: media,
    };
    const results = await Promise.allSettled([
      createApplicationSelection(root, selection, environment),
      createApplicationSelection(root, selection, environment),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of results)
      if (result.status === "rejected") assert.match(String(result.reason), /already exists/u);
    const bytes = await readFile(environment.MTG_TOOL_APPLICATION_SELECTION);
    assert.deepEqual(await readApplicationSelection(root, environment), selection);
    await assert.rejects(createApplicationSelection(root, selection, environment), /already exists/u);
    assert.deepEqual(await readFile(environment.MTG_TOOL_APPLICATION_SELECTION), bytes);
  });
});

test("falls back to an exclusive create when hard links are unsupported", async () => {
  await withManagedFixture("selection-link-fallback", async (root) => {
    const path = join(root, "selection.json");
    const bytes = Buffer.from('{"format":"fallback"}\n');
    const noLinks = async () => {
      const error = new Error("hard links are unsupported");
      error.code = "EPERM";
      throw error;
    };
    await publishApplicationSelection(path, bytes, noLinks);
    assert.deepEqual(await readFile(path), bytes);
    await assert.rejects(publishApplicationSelection(path, Buffer.from("second\n"), noLinks), /already exists/u);
    assert.deepEqual(await readFile(path), bytes);
    const secondPath = join(root, "selection-2.json");
    await publishApplicationSelection(secondPath, bytes);
    assert.deepEqual(await readFile(secondPath), bytes);
  });
});

test("switches forward when the previous backup/media directories no longer exist", async () => {
  await withManagedFixture("selection-missing-old-dirs", async (root) => {
    const oldStoreDirectory = join(root, "old-store");
    const newStoreDirectory = join(root, "new-store");
    await mkdir(oldStoreDirectory);
    await mkdir(newStoreDirectory);
    const oldCheckpoint = join(oldStoreDirectory, "initialization.json");
    const newCheckpoint = join(newStoreDirectory, "initialization.json");
    await writeFile(oldCheckpoint, JSON.stringify({ controlFormat: "composition-facts-physical-allocations-v2" }));
    await writeFile(
      newCheckpoint,
      JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
    );
    const oldBackup = join(oldStoreDirectory, "missing-backups");
    const oldMedia = join(oldStoreDirectory, "missing-media");
    const newBackup = join(newStoreDirectory, "backups");
    const newMedia = join(newStoreDirectory, "media");
    for (const directory of [newBackup, newMedia]) await mkdir(directory);

    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    const oldSelection = {
      format: selectionFormat,
      checkpoint: { path: oldCheckpoint, sha256: hashBytes(await readFile(oldCheckpoint)) },
      backupDirectory: oldBackup,
      mediaDirectory: oldMedia,
    };
    const newSelection = {
      format: selectionFormat,
      checkpoint: { path: newCheckpoint, sha256: hashBytes(await readFile(newCheckpoint)) },
      backupDirectory: newBackup,
      mediaDirectory: newMedia,
    };
    await writeFile(configuration, JSON.stringify(oldSelection));
    await writeApplicationSelection(root, newSelection, environment);
    assert.deepEqual(await readApplicationSelection(root, environment), newSelection);
  });
});

test("fails closed when the existing selection is missing or corrupted", async () => {
  await withManagedFixture("selection-previous-fail-closed", async (root) => {
    const oldStoreDirectory = join(root, "old-store");
    const newStoreDirectory = join(root, "new-store");
    await mkdir(oldStoreDirectory);
    await mkdir(newStoreDirectory);
    const oldCheckpoint = join(oldStoreDirectory, "initialization.json");
    const newCheckpoint = join(newStoreDirectory, "initialization.json");
    await writeFile(oldCheckpoint, JSON.stringify({ controlFormat: "composition-facts-physical-allocations-v2" }));
    await writeFile(
      newCheckpoint,
      JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
    );
    const oldBackup = join(oldStoreDirectory, "backups");
    const oldMedia = join(oldStoreDirectory, "media");
    const newBackup = join(newStoreDirectory, "backups");
    const newMedia = join(newStoreDirectory, "media");
    for (const directory of [oldBackup, oldMedia, newBackup, newMedia]) await mkdir(directory);

    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    const next = {
      format: selectionFormat,
      checkpoint: { path: newCheckpoint, sha256: hashBytes(await readFile(newCheckpoint)) },
      backupDirectory: newBackup,
      mediaDirectory: newMedia,
    };

    const missingCheckpoint = {
      format: selectionFormat,
      checkpoint: { path: join(oldStoreDirectory, "missing.json"), sha256: "a".repeat(64) },
      backupDirectory: oldBackup,
      mediaDirectory: oldMedia,
    };
    await writeFile(configuration, JSON.stringify(missingCheckpoint));
    const missingBytes = await readFile(configuration);
    await assert.rejects(
      writeApplicationSelection(root, next, environment),
      /Current application selection is invalid or unreadable/u,
    );
    assert.deepEqual(await readFile(configuration), missingBytes);

    const corruptCheckpoint = {
      ...missingCheckpoint,
      checkpoint: { path: oldCheckpoint, sha256: hashBytes(await readFile(oldCheckpoint)) },
    };
    await writeFile(configuration, JSON.stringify(corruptCheckpoint));
    await writeFile(oldCheckpoint, JSON.stringify({ controlFormat: "changed" }));
    const corruptBytes = await readFile(configuration);
    await assert.rejects(
      writeApplicationSelection(root, next, environment),
      /Current application selection is invalid or unreadable/u,
    );
    assert.deepEqual(await readFile(configuration), corruptBytes);

    const freshConfiguration = join(root, "fresh-selection.json");
    const freshEnvironment = { MTG_TOOL_APPLICATION_SELECTION: freshConfiguration };
    await writeApplicationSelection(root, next, freshEnvironment);
    assert.deepEqual(await readApplicationSelection(root, freshEnvironment), next);
  });
});

async function switchableStores(root) {
  const oldStoreDirectory = join(root, "old-store");
  const newStoreDirectory = join(root, "new-store");
  await mkdir(oldStoreDirectory);
  await mkdir(newStoreDirectory);
  const oldCheckpoint = join(oldStoreDirectory, "initialization.json");
  const newCheckpoint = join(newStoreDirectory, "initialization.json");
  await writeFile(oldCheckpoint, JSON.stringify({ controlFormat: "composition-facts-physical-allocations-v2" }));
  await writeFile(
    newCheckpoint,
    JSON.stringify({ controlFormat: "composition-facts-named-collections-registered-decks-v1" }),
  );
  const stores = {
    oldStoreDirectory,
    newStoreDirectory,
    oldCheckpoint,
    newCheckpoint,
    oldBackup: join(oldStoreDirectory, "backups"),
    oldMedia: join(oldStoreDirectory, "media"),
    newBackup: join(newStoreDirectory, "backups"),
    newMedia: join(newStoreDirectory, "media"),
  };
  for (const directory of [stores.oldBackup, stores.oldMedia, stores.newBackup, stores.newMedia])
    await mkdir(directory);
  return stores;
}

function switchApplicationSelection(root, environment, stores, checkpointSha256) {
  return spawnSync(
    process.execPath,
    [
      join(projectRoot, "scripts", "application-selection.mjs"),
      "switch",
      root,
      stores.newCheckpoint,
      checkpointSha256,
      stores.newBackup,
      stores.newMedia,
    ],
    {
      env: { ...process.env, ...environment },
      windowsHide: true,
      encoding: "utf8",
    },
  );
}

test("CLI switch carries the previous refresh and rules configuration beside the new store", async () => {
  await withManagedFixture("selection-cli-config", async (root) => {
    const stores = await switchableStores(root);
    const refresh = join(stores.oldStoreDirectory, "refresh.json");
    const rules = join(stores.oldStoreDirectory, "rules.json");
    await writeFile(refresh, "refresh configuration");
    await writeFile(rules, "rules configuration");

    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    const oldSelection = {
      format: selectionFormat,
      checkpoint: { path: stores.oldCheckpoint, sha256: hashBytes(await readFile(stores.oldCheckpoint)) },
      backupDirectory: stores.oldBackup,
      mediaDirectory: stores.oldMedia,
      refreshConfiguration: { path: refresh, sha256: hashBytes(await readFile(refresh)) },
      rulesConfiguration: { path: rules, sha256: hashBytes(await readFile(rules)) },
    };
    await writeFile(configuration, JSON.stringify(oldSelection));
    const result = switchApplicationSelection(
      root,
      environment,
      stores,
      hashBytes(await readFile(stores.newCheckpoint)),
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const switched = await readApplicationSelection(root, environment);
    const copiedRefresh = join(stores.newStoreDirectory, basename(refresh));
    const copiedRules = join(stores.newStoreDirectory, basename(rules));
    assert.equal(switched.refreshConfiguration.path, copiedRefresh);
    assert.equal(switched.rulesConfiguration.path, copiedRules);
    assert.equal(switched.refreshConfiguration.sha256, oldSelection.refreshConfiguration.sha256);
    assert.equal(switched.rulesConfiguration.sha256, oldSelection.rulesConfiguration.sha256);
    assert.deepEqual(await readFile(copiedRefresh), await readFile(refresh));
    assert.deepEqual(await readFile(copiedRules), await readFile(rules));

    // The previous store folder is retirable because every selected path now lives in the new one.
    await rm(stores.oldStoreDirectory, { recursive: true, force: true });
    const resolved = await readApplicationSelection(root, environment);
    for (const path of [
      resolved.checkpoint.path,
      resolved.refreshConfiguration.path,
      resolved.rulesConfiguration.path,
      resolved.backupDirectory,
      resolved.mediaDirectory,
    ])
      await lstat(path);
  });
});

test("CLI switch refuses a missing carried configuration and leaves the selection unchanged", async () => {
  await withManagedFixture("selection-cli-config-missing", async (root) => {
    const stores = await switchableStores(root);
    const refresh = join(stores.oldStoreDirectory, "refresh.json");
    await writeFile(refresh, "refresh configuration");
    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    await writeFile(
      configuration,
      JSON.stringify({
        format: selectionFormat,
        checkpoint: { path: stores.oldCheckpoint, sha256: hashBytes(await readFile(stores.oldCheckpoint)) },
        backupDirectory: stores.oldBackup,
        mediaDirectory: stores.oldMedia,
        refreshConfiguration: { path: refresh, sha256: hashBytes(await readFile(refresh)) },
      }),
    );
    const before = await readFile(configuration);
    await unlink(refresh);

    const result = switchApplicationSelection(
      root,
      environment,
      stores,
      hashBytes(await readFile(stores.newCheckpoint)),
    );
    assert.notEqual(result.status, 0, "A missing carried configuration must refuse the switch");
    assert.match(result.stderr, /invalid or unreadable; refusing to switch/u);
    assert.deepEqual(await readFile(configuration), before, "Refused switch changed the selection file");
    await assert.rejects(lstat(join(stores.newStoreDirectory, basename(refresh))), { code: "ENOENT" });
  });
});

test("switch refuses to overwrite a different same-named configuration in the new store", async () => {
  await withManagedFixture("selection-switch-config-collision", async (root) => {
    const stores = await switchableStores(root);
    const refresh = join(stores.oldStoreDirectory, "refresh.json");
    const occupied = join(stores.newStoreDirectory, "refresh.json");
    await writeFile(refresh, "refresh configuration");
    await writeFile(occupied, "the new store's own file");
    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    const refreshConfiguration = { path: refresh, sha256: hashBytes(await readFile(refresh)) };
    await writeFile(
      configuration,
      JSON.stringify({
        format: selectionFormat,
        checkpoint: { path: stores.oldCheckpoint, sha256: hashBytes(await readFile(stores.oldCheckpoint)) },
        backupDirectory: stores.oldBackup,
        mediaDirectory: stores.oldMedia,
        refreshConfiguration,
      }),
    );
    const before = await readFile(configuration);
    await assert.rejects(
      writeApplicationSelection(
        root,
        {
          format: selectionFormat,
          checkpoint: { path: stores.newCheckpoint, sha256: hashBytes(await readFile(stores.newCheckpoint)) },
          backupDirectory: stores.newBackup,
          mediaDirectory: stores.newMedia,
          refreshConfiguration,
        },
        environment,
      ),
      /a different refresh\.json is already there/u,
    );
    assert.deepEqual(await readFile(occupied), Buffer.from("the new store's own file"));
    assert.deepEqual(await readFile(configuration), before);
  });
});

test("switch leaves a configuration outside the previous store where it was", async () => {
  await withManagedFixture("selection-switch-config-outside", async (root) => {
    const stores = await switchableStores(root);
    const shared = join(root, "shared");
    await mkdir(shared);
    const refresh = join(stores.oldStoreDirectory, "refresh.json");
    const rules = join(shared, "rules.json");
    await writeFile(refresh, "refresh configuration");
    await writeFile(rules, "rules configuration");

    const configuration = join(root, "selection.json");
    const environment = { MTG_TOOL_APPLICATION_SELECTION: configuration };
    await writeFile(
      configuration,
      JSON.stringify({
        format: selectionFormat,
        checkpoint: { path: stores.oldCheckpoint, sha256: hashBytes(await readFile(stores.oldCheckpoint)) },
        backupDirectory: stores.oldBackup,
        mediaDirectory: stores.oldMedia,
        refreshConfiguration: { path: refresh, sha256: hashBytes(await readFile(refresh)) },
        rulesConfiguration: { path: rules, sha256: hashBytes(await readFile(rules)) },
      }),
    );
    await writeApplicationSelection(
      root,
      {
        format: selectionFormat,
        checkpoint: { path: stores.newCheckpoint, sha256: hashBytes(await readFile(stores.newCheckpoint)) },
        backupDirectory: stores.newBackup,
        mediaDirectory: stores.newMedia,
        refreshConfiguration: { path: refresh, sha256: hashBytes(await readFile(refresh)) },
        rulesConfiguration: { path: rules, sha256: hashBytes(await readFile(rules)) },
      },
      environment,
    );
    const switched = await readApplicationSelection(root, environment);
    assert.equal(switched.refreshConfiguration.path, join(stores.newStoreDirectory, basename(refresh)));
    assert.equal(switched.rulesConfiguration.path, rules);
    assert.deepEqual(await readFile(rules), Buffer.from("rules configuration"));
  });
});

test("backup-directory setter remains available for an existing ledger selection", async () => {
  await withManagedFixture("selection-ledger-setter", async (root) => {
    const fixture = await managedSelectionFixture(root, "selection");
    await writeFile(fixture.checkpoint, JSON.stringify({ controlFormat: "composition-facts-physical-allocations-v2" }));
    const selection = JSON.parse(await readFile(fixture.configuration));
    selection.checkpoint.sha256 = hashBytes(await readFile(fixture.checkpoint));
    await writeFile(fixture.configuration, JSON.stringify(selection));
    const setter = await createApplicationSelectionBackupDirectorySetter({
      repoRoot: root,
      environment: fixture.environment,
      checkpoint: fixture.checkpoint,
      checkpointSha256: selection.checkpoint.sha256,
      initialBackupDirectory: fixture.first,
    });
    assert.equal(typeof setter, "function");
    assert.equal((await setter.getManagedBackupContext()).destinationDirectory, fixture.first);
  });
});
