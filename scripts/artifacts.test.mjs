import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import nodeFs from "node:fs";
import fsPromises from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
  access,
  readdir,
  stat,
  utimes,
  chmod,
  link,
  rename,
} from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
  artifactStatus,
  acknowledgeAbsentArtifact,
  beginArtifact,
  finishArtifact,
  initializeArtifacts,
  maintainArtifacts,
  restoreBatch,
  retireArtifact,
  retireArtifacts,
  recordArtifactCustody,
  enrollReviewedArtifact,
  setArtifactGate,
  setArtifactPin,
  sweepArtifacts,
  contains,
  projectRoot,
} from "./artifacts.mjs";
import { runManagedProducer } from "./artifact-run.mjs";
import { ensureSafeToDeleteDirectory } from "./safe-to-delete.mjs";

async function fixture(run) {
  // realpath: the Windows runner temp dir is an 8.3 alias (RUNNER~1), which the link guard rejects.
  const parent = await fsPromises.realpath(await mkdtemp(join(tmpdir(), "archive-artifacts-")));
  const root = join(parent, "repo"),
    desktop = join(parent, "desktop");
  await mkdir(root);
  await mkdir(desktop);
  try {
    await initializeArtifacts(root, desktop);
    await run({ root, desktop, parent });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}
async function output(root, name, options = {}) {
  const path = join(root, ".local", "managed-artifacts", name);
  const e = await beginArtifact({ root, path, kind: "verification", group: "test", ...options });
  await writeFile(join(path, "proof.txt"), `authored bytes: ${name}\n`);
  await finishArtifact(root, e.id, options.status || "passed");
  return e;
}
async function three(root, options) {
  const first = await output(root, "old", options);
  await new Promise((done) => setTimeout(done, 5));
  await output(root, "middle", options);
  await new Promise((done) => setTimeout(done, 5));
  await output(root, "new", options);
  return first;
}
function memberPathOfLength(length) {
  const parts = [];
  let left = length;
  while (left > 100) {
    parts.push("d".repeat(80));
    left -= 81;
  }
  parts.push("f".repeat(left));
  return join(...parts);
}

test("preview is read-only, pins hold until explicit results, and a real move/restore preserves bytes", async () =>
  fixture(async ({ root, desktop }) => {
    const first = await three(root, { gates: ["personal-walkthrough"] });
    const prior = await readFile(join(root, ".local/artifacts/index.json"), "utf8");
    let result = await sweepArtifacts(root, { dryRun: true, commands: [] });
    assert(result.results.every((x) => x.action === "hold"));
    assert.equal(await readFile(join(root, ".local/artifacts/index.json"), "utf8"), prior);
    assert.equal((await readdir(join(desktop, "Project Trash"))).length, 0);
    await setArtifactGate(root, "personal-walkthrough", true, "Explicit synthetic user results: passed");
    result = await sweepArtifacts(root, { commands: [] });
    const moved = result.results.find((x) => x.action === "moved");
    assert.equal(moved.id, first.id);
    assert.equal(await readFile(join(moved.destination, "proof.txt"), "utf8"), "authored bytes: old\n");
    await assert.rejects(access(first.path));
    assert.equal((await sweepArtifacts(root, { commands: [] })).results.filter((x) => x.action === "moved").length, 0);
    await restoreBatch(root, result.batch);
    assert.equal(await readFile(join(first.path, "proof.txt"), "utf8"), "authored bytes: old\n");
    assert((await artifactStatus(root)).entries.find((e) => e.id === first.id).pins.includes("restored"));
  }));

test("new moves use the short id-prefixed batch layout", async () =>
  fixture(async ({ root }) => {
    const first = await output(root, "short-layout", { kind: "runtime-proof" });
    const result = await sweepArtifacts(root, { commands: [] });
    const moved = result.results.find((x) => x.id === first.id);
    assert.equal(moved.action, "moved");
    assert.equal(moved.destination, join(result.batch, first.id.slice(0, 8)));
    assert(moved.destination.length < join(result.batch, "project", relative(root, first.path)).length);
  }));

test(
  "a payload whose member would reach 260 characters is blocked with source and index intact",
  { skip: process.platform !== "win32" },
  async () =>
    fixture(async ({ root, desktop }) => {
      const path = join(root, ".local/managed-artifacts/too-long");
      const entry = await beginArtifact({ root, path, kind: "runtime-proof", group: "long-path" });
      const safe = join(desktop, "Project Trash", "SAFE TO DELETE");
      const stampLength = new Date().toISOString().replaceAll(":", "-").length;
      const destinationLength = join(safe, "0".repeat(stampLength + 1 + 8), entry.id.slice(0, 8)).length;
      const member = memberPathOfLength(260 - destinationLength - 1);
      const memberPath = join(path, member);
      await mkdir(dirname(memberPath), { recursive: true });
      await writeFile(memberPath, "authored long member\n");
      const closed = await finishArtifact(root, entry.id, "passed");
      const before = await stat(memberPath, { bigint: true });
      const result = await sweepArtifacts(root, { commands: [] });
      const blocked = result.results.find((x) => x.id === entry.id);
      assert.equal(blocked.action, "blocked");
      assert.match(blocked.reason, /260/);
      assert(blocked.reason.includes(entry.id));
      assert.equal(blocked.reason.includes("\n"), false);
      const after = (await artifactStatus(root)).entries.find((x) => x.id === entry.id);
      assert.equal(after.state, "complete");
      assert.equal(after.seal, closed.seal);
      assert.equal(after.destination, undefined);
      assert.equal(after.batch, undefined);
      assert.equal(await readFile(memberPath, "utf8"), "authored long member\n");
      assert.equal((await stat(memberPath, { bigint: true })).mtimeNs, before.mtimeNs);
      await assert.rejects(access(safe));
    }),
);

test("a moving entry in the old project layout is still recovered and restored", async () =>
  fixture(async ({ root }) => {
    const entry = await output(root, "legacy-layout", { kind: "runtime-proof" });
    const interrupted = await sweepArtifacts(root, {
      commands: [],
      afterMove: (e) => {
        if (e.id === entry.id) throw new Error("Injected interruption");
      },
    });
    const moving = (await artifactStatus(root)).entries.find((e) => e.id === entry.id);
    assert.equal(moving.state, "moving");
    const legacyDestination = join(moving.batch, "project", relative(root, entry.path));
    await mkdir(dirname(legacyDestination), { recursive: true });
    await rename(moving.destination, legacyDestination);
    const indexPath = join(root, ".local/artifacts/index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    index.entries.find((e) => e.id === entry.id).destination = legacyDestination;
    await writeFile(indexPath, JSON.stringify(index));
    const manifestPath = join(interrupted.batch, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.entries.find((e) => e.id === entry.id).destination = legacyDestination;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await sweepArtifacts(root, { commands: [] });
    const recovered = (await artifactStatus(root)).entries.find((e) => e.id === entry.id);
    assert.equal(recovered.state, "quarantined");
    assert.equal(recovered.destination, legacyDestination);
    assert.equal(await readFile(join(legacyDestination, "proof.txt"), "utf8"), "authored bytes: legacy-layout\n");
    assert.equal((await restoreBatch(root, interrupted.batch)).restored, true);
    assert.equal(await readFile(join(entry.path, "proof.txt"), "utf8"), "authored bytes: legacy-layout\n");
  }));

test("two payloads with the same basename in one batch do not collide", async () =>
  fixture(async ({ root, parent }) => {
    const internal = join(root, ".local/managed-artifacts/archive-same");
    const external = join(parent, "archive-same");
    const begin = async (path, group) => {
      const entry = await beginArtifact({ root, path, kind: "runtime-proof", group });
      await writeFile(join(path, "proof.txt"), `${group}\n`);
      await finishArtifact(root, entry.id, "passed");
      return entry;
    };
    const a = await begin(internal, "internal");
    const b = await begin(external, "external");
    const result = await sweepArtifacts(root, { commands: [] });
    const movedA = result.results.find((r) => r.id === a.id);
    const movedB = result.results.find((r) => r.id === b.id);
    assert.equal(movedA.action, "moved", JSON.stringify(movedA));
    assert.equal(movedB.action, "moved", JSON.stringify(movedB));
    assert.equal(movedA.destination, join(result.batch, a.id.slice(0, 8)));
    assert.equal(movedB.destination, join(result.batch, b.id.slice(0, 8)));
    assert.notEqual(movedA.destination, movedB.destination);
    assert.equal(await readFile(join(movedA.destination, "proof.txt"), "utf8"), "internal\n");
    assert.equal(await readFile(join(movedB.destination, "proof.txt"), "utf8"), "external\n");
  }));

test(
  "a curly quote in another program's command line does not stop the consumer check",
  {
    skip: process.platform !== "win32",
  },
  async () =>
    fixture(async ({ root }) => {
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "say \u201chi\u201d there"], {
        stdio: "ignore",
      });
      try {
        await once(other, "spawn");
        await output(root, "beside-curly-quotes", { group: "proof" });
      } finally {
        other.kill();
      }
    }),
);

test("selected paths, active consumers, dependencies and user pins override retention", async () =>
  fixture(async ({ root }) => {
    const first = await three(root);
    await writeFile(
      join(root, ".local/application-selection.json"),
      JSON.stringify({ checkpoint: { path: join(first.path, "restoration.json") } }),
    );
    assert(
      (await sweepArtifacts(root, { commands: [] })).results.find((x) => x.id === first.id).reason.includes("selected"),
    );
    await writeFile(join(root, ".local/application-selection.json"), "{}");
    assert(
      (await sweepArtifacts(root, { commands: [`node ${first.path.replaceAll("\\", "/")}/consumer.js`] })).results
        .find((x) => x.id === first.id)
        .reason.includes("active"),
    );
    const dependent = await output(root, "dependent", { group: "proof", dependencies: [first.path] });
    assert(
      (await sweepArtifacts(root, { commands: [] })).results
        .find((x) => x.id === first.id)
        .reason.includes("referenced"),
    );
    await setArtifactPin(root, dependent.id, "investigation");
    await setArtifactPin(root, first.id, "recovery baseline");
    assert(
      (await sweepArtifacts(root, { commands: [] })).results.find((x) => x.id === first.id).reason.includes("pinned"),
    );
  }));

test("accepted disposable payloads have no extra full-copy allowance, while pins still protect them", async () =>
  fixture(async ({ root }) => {
    const payload = await output(root, "payload", {
      kind: "foundation-restore",
      group: "acceptance",
      gates: ["personal-walkthrough"],
    });
    assert.equal((await sweepArtifacts(root, { commands: [] })).results[0].action, "hold");
    await setArtifactGate(root, "personal-walkthrough", true, "Explicit synthetic acceptance results");
    await setArtifactPin(root, payload.id, "recovery evidence");
    assert.match((await sweepArtifacts(root, { commands: [] })).results[0].reason, /pinned/);
    await setArtifactPin(root, payload.id, "recovery evidence", false);
    assert.equal((await sweepArtifacts(root, { commands: [] })).results[0].action, "moved");
  }));

test("unknown old directories cannot be adopted and changed or linked payloads remain in place", async () =>
  fixture(async ({ root, parent }) => {
    const unknown = join(root, ".local/managed-artifacts/unknown");
    await mkdir(unknown, { recursive: true });
    await writeFile(join(unknown, "keep"), "user");
    await assert.rejects(
      beginArtifact({ root, path: unknown, kind: "verification", group: "x", adoptEmpty: true }),
      /empty/,
    );
    await assert.rejects(beginArtifact({ root, path: root, kind: "verification", group: "x" }), /Unsafe/);
    const first = await three(root);
    await writeFile(join(first.path, "proof.txt"), "changed");
    assert(
      (await sweepArtifacts(root, { commands: [] })).results.find((x) => x.id === first.id).reason.includes("changed"),
    );
    const alias = join(root, ".local/managed-artifacts/alias");
    await symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(beginArtifact({ root, path: alias, kind: "verification", group: "x" }), /Linked/);
    await access(join(unknown, "keep"));
  }));

test("selection changes before or after a move preserve the newly selected output", async () =>
  fixture(async ({ root }) => {
    const first = await three(root);
    const r = await sweepArtifacts(root, {
      commands: [],
      beforeMove: async () => {
        await writeFile(
          join(root, ".local/application-selection.json"),
          JSON.stringify({ mediaDirectory: first.path }),
        );
      },
    });
    assert.equal(r.results.find((x) => x.id === first.id).action, "blocked");
    await access(first.path);
    await writeFile(join(root, ".local/application-selection.json"), "{}");
    const rolledBack = await sweepArtifacts(root, {
      commands: [],
      afterMove: async () => {
        await writeFile(
          join(root, ".local/application-selection.json"),
          JSON.stringify({ mediaDirectory: first.path }),
        );
      },
    });
    assert.equal(rolledBack.results.find((x) => x.id === first.id).action, "blocked");
    assert.equal(
      JSON.parse(await readFile(join(rolledBack.batch, "manifest.json"), "utf8")).entries[0].state,
      "restored",
    );
    assert((await artifactStatus(root)).entries.find((entry) => entry.id === first.id).pins.includes("restored"));
    assert.equal((await restoreBatch(root, rolledBack.batch)).restored, true);
    await access(first.path);
  }));

test("a journal recovers an interrupted rename and restoration refuses occupied original paths", async () =>
  fixture(async ({ root }) => {
    const first = await three(root);
    const r = await sweepArtifacts(root, {
      commands: [],
      afterMove: () => {
        throw new Error("Injected interruption");
      },
    });
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === first.id).state, "moving");
    await sweepArtifacts(root, { commands: [] });
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === first.id).state, "quarantined");
    await mkdir(first.path);
    await writeFile(join(first.path, "new-user-file"), "preserve");
    await assert.rejects(restoreBatch(root, r.batch), /exists/);
    assert.equal(await readFile(join(first.path, "new-user-file"), "utf8"), "preserve");
  }));

test("an ambiguous purged journal stays isolated and protects its dependency while unrelated work continues", async () =>
  fixture(async ({ root }) => {
    const restorable = await output(root, "journal-restorable", { kind: "runtime-proof" });
    const moved = await sweepArtifacts(root, { commands: [] });
    assert.equal(moved.results.find((r) => r.id === restorable.id).action, "moved");
    const dependency = await output(root, "journal-dependency", { kind: "runtime-proof" });
    const lost = await output(root, "journal-lost", { kind: "runtime-proof", dependencies: [dependency.path] });
    await sweepArtifacts(root, {
      commands: [],
      afterMove: () => {
        throw new Error("Injected interruption");
      },
    });
    const destination = (await artifactStatus(root)).entries.find((e) => e.id === lost.id).destination;
    await rm(lost.path, { recursive: true, force: true });
    await rm(destination, { recursive: true, force: true });
    // Independent restoration still completes across the ambiguous journal.
    assert.equal((await restoreBatch(root, moved.batch)).restored, true);
    await access(join(restorable.path, "proof.txt"));
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === lost.id).state, "moving");
    const unrelated = await output(root, "journal-unrelated", { kind: "runtime-proof" });
    const index = join(root, ".local/artifacts/index.json"),
      before = await readFile(index, "utf8");
    const preview = await sweepArtifacts(root, { dryRun: true, commands: [] });
    assert.equal(await readFile(index, "utf8"), before);
    assert.equal(preview.results.find((r) => r.id === unrelated.id).action, "would-move");
    const result = await sweepArtifacts(root, { commands: [] });
    assert.equal(result.results.find((r) => r.id === lost.id).action, "blocked");
    assert.match(result.results.find((r) => r.id === lost.id).reason, /neither source nor expected destination/);
    assert.equal(result.results.find((r) => r.id === unrelated.id).action, "moved");
    const retained = (await artifactStatus(root)).entries.find((e) => e.id === lost.id);
    assert.equal(retained.state, "moving");
    assert.equal(retained.recovery.status, "needs-review");
    assert.equal(retained.recovery.code, "both-locations-absent");
    assert.equal(retained.disposition.decision, "hold");
    assert.equal(retained.disposition.reasonCode, "recovery-required");
    await access(join(dependency.path, "proof.txt"));
    await assert.rejects(access(destination));
  }));

test("both-present and changed-seal journals preserve both locations and dependencies while unrelated output moves", async () =>
  fixture(async ({ root }) => {
    const dependency = await output(root, "seal-dependency", { kind: "runtime-proof" });
    const duplicate = await output(root, "journal-duplicate", {
      kind: "runtime-proof",
      dependencies: [dependency.path],
    });
    const changed = await output(root, "journal-changed", {
      kind: "runtime-proof",
      dependencies: [dependency.path],
    });
    await sweepArtifacts(root, {
      commands: [],
      afterMove: () => {
        throw new Error("Injected interruption");
      },
    });
    const entries = (await artifactStatus(root)).entries;
    const duplicateEntry = entries.find((e) => e.id === duplicate.id);
    const changedEntry = entries.find((e) => e.id === changed.id);
    await mkdir(duplicate.path);
    await writeFile(join(duplicate.path, "authored-user-file"), "preserve");
    await writeFile(join(changedEntry.destination, "proof.txt"), "changed authored bytes");
    const unrelated = await output(root, "seal-unrelated", { kind: "runtime-proof" });
    const result = await sweepArtifacts(root, { commands: [] });
    assert.equal(result.results.find((r) => r.id === unrelated.id).action, "moved");
    for (const id of [duplicate.id, changed.id])
      assert.equal(result.results.find((r) => r.id === id).action, "blocked");
    assert.match(result.results.find((r) => r.id === duplicate.id).reason, /both source and destination/);
    assert.match(result.results.find((r) => r.id === changed.id).reason, /inventory changed/);
    await access(join(duplicate.path, "authored-user-file"));
    assert.equal(
      await readFile(join(duplicateEntry.destination, "proof.txt"), "utf8"),
      "authored bytes: journal-duplicate\n",
    );
    assert.equal(await readFile(join(changedEntry.destination, "proof.txt"), "utf8"), "changed authored bytes");
    await access(join(dependency.path, "proof.txt"));
    const retained = (await artifactStatus(root)).entries;
    assert.equal(retained.find((e) => e.id === duplicate.id).recovery.code, "both-locations-present");
    assert.equal(retained.find((e) => e.id === changed.id).recovery.code, "seal-changed");
  }));

async function purgedJournal(root, name) {
  const entry = await output(root, name, { kind: "runtime-proof" });
  await sweepArtifacts(root, {
    commands: [],
    afterMove: (e) => {
      if (e.id === entry.id) throw new Error("Injected interrupted publication");
    },
  });
  const journal = (await artifactStatus(root)).entries.find((e) => e.id === entry.id);
  await rm(journal.destination, { recursive: true });
  return journal;
}

// #216: a journal written before the SAFE TO DELETE move has a batch directly in
// the Trash root; rewrite index and receipt so recovery must accept that shape.
async function legacyBatch(root, desktop, journal) {
  const batch = join(join(desktop, "Project Trash"), basename(journal.batch)),
    destination = join(batch, relative(journal.batch, journal.destination));
  await rename(journal.batch, batch);
  const indexPath = join(root, ".local/artifacts/index.json"),
    index = JSON.parse(await readFile(indexPath, "utf8")),
    entry = index.entries.find((e) => e.id === journal.id);
  entry.batch = batch;
  entry.destination = destination;
  await writeFile(indexPath, JSON.stringify(index));
  const manifestPath = join(batch, "manifest.json"),
    manifest = JSON.parse(await readFile(manifestPath, "utf8")),
    receipt = manifest.entries.find((e) => e.id === journal.id);
  if (receipt) receipt.destination = destination;
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { ...journal, batch, destination };
}

test("explicit absent reconciliation requires a note and ends only a missing journal without accepting gates", async () =>
  fixture(async ({ root }) => {
    const journal = await purgedJournal(root, "ack-lost");
    const before = await artifactStatus(root);
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, ""), /note/);
    const disposition = await acknowledgeAbsentArtifact(
      root,
      journal.id,
      "Authored test operator verified both locations absent",
    );
    assert.equal(disposition.decision, "absent");
    assert.equal(disposition.currentPath, null);
    const after = await artifactStatus(root),
      entry = after.entries.find((e) => e.id === journal.id);
    assert.equal(entry.state, "absent");
    assert.equal(entry.reconciliation.previousState, "moving");
    assert.equal(entry.recovery, undefined);
    assert.deepEqual(after.gates, before.gates);
    const restored = await restoreBatch(root, journal.batch);
    assert.equal(restored.restored, false);
    assert.deepEqual(restored.absent, [journal.id]);
    await assert.rejects(access(journal.path));
  }));

test("absent reconciliation refuses selected, dependent, occupied, foreign and redirected journals", async () =>
  fixture(async ({ root, desktop, parent }) => {
    const journal = await purgedJournal(root, "ack-protected"),
      note = "Synthetic checked absence";
    const selectionPath = join(root, ".local/application-selection.json");
    await writeFile(selectionPath, JSON.stringify({ checkpoint: { path: join(journal.path, "restoration.json") } }));
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, note), /Selected/);
    await writeFile(selectionPath, "{}");
    const consumer = await output(root, "ack-consumer", { kind: "runtime-input", dependencies: [journal.path] });
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, note), /referenced/);
    await retireArtifact(root, consumer.id, "Authored consumer ended");
    await mkdir(journal.path);
    await writeFile(join(journal.path, "foreign.txt"), "Do not overwrite");
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, note), /Both journal locations/);
    assert.equal(await readFile(join(journal.path, "foreign.txt"), "utf8"), "Do not overwrite");
    await rm(journal.path, { recursive: true });
    const indexPath = join(root, ".local/artifacts/index.json"),
      originalIndex = await readFile(indexPath, "utf8");
    const redirected = JSON.parse(originalIndex);
    redirected.entries.find((e) => e.id === journal.id).destination = join(parent, "foreign-absent");
    await writeFile(indexPath, JSON.stringify(redirected));
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, note), /Invalid artifact journal/);
    await writeFile(indexPath, originalIndex);
    const target = join(parent, "ack-link-target");
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "Unchanged target");
    await symlink(target, journal.path, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, note), /Linked/);
    assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "Unchanged target");
  }));

test("an active process reference prevents absent reconciliation", { skip: process.platform !== "win32" }, async () =>
  fixture(async ({ root }) => {
    const journal = await purgedJournal(root, "ack-process");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", journal.path], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    try {
      await assert.rejects(acknowledgeAbsentArtifact(root, journal.id, "Checked absent files"), /active process/);
    } finally {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  }),
);

test("restoring a mixed batch reports the uncertain member and restores independent intact members", async () =>
  fixture(async ({ root }) => {
    const intact = await output(root, "mixed-intact", { kind: "runtime-proof" });
    const lost = await output(root, "mixed-lost", { kind: "runtime-proof" });
    const result = await sweepArtifacts(root, {
      commands: [],
      afterMove: (e) => {
        if (e.id === lost.id) throw new Error("Injected interrupted publication");
      },
    });
    const journal = (await artifactStatus(root)).entries.find((e) => e.id === lost.id);
    await rm(journal.destination, { recursive: true });
    const restored = await restoreBatch(root, result.batch);
    assert.equal(restored.restored, false);
    assert.equal(restored.blocked[0].id, lost.id);
    assert(restored.restoredIds.includes(intact.id));
    assert.equal(await readFile(join(intact.path, "proof.txt"), "utf8"), "authored bytes: mixed-intact\n");
    await assert.rejects(access(lost.path));
    // The real CLI must report a partial restore as failure, without undoing
    // the intact member or authorizing the absent one.
    await mkdir(join(root, "scripts"));
    for (const file of [
      "artifacts.mjs",
      "artifact-disposition.mjs",
      "artifact-delete-access.mjs",
      "local-audit.mjs",
      "safe-to-delete.mjs",
    ])
      await writeFile(join(root, "scripts", file), await readFile(new URL(file, import.meta.url)));
    const cli = spawnSync(process.execPath, [join(root, "scripts/artifacts.mjs"), "restore", "--batch", result.batch], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).blocked[0].id, lost.id);
    assert.equal(await readFile(join(intact.path, "proof.txt"), "utf8"), "authored bytes: mixed-intact\n");
  }));

test("running producers remain held", async () =>
  fixture(async ({ root }) => {
    const e = await beginArtifact({
      root,
      path: join(root, ".local/managed-artifacts/running"),
      kind: "verification",
      group: "test",
    });
    assert.equal((await sweepArtifacts(root, { commands: [] })).results.find((x) => x.id === e.id).reason, "running");
  }));

test("crash recovery restores a newly selected output before finalizing the interrupted quarantine", async () =>
  fixture(async ({ root }) => {
    const first = await three(root);
    const interrupted = await sweepArtifacts(root, {
      commands: [],
      afterMove: async () => {
        await writeFile(
          join(root, ".local/application-selection.json"),
          JSON.stringify({ mediaDirectory: first.path }),
        );
        throw new Error("Injected process interruption before dependency recheck");
      },
    });
    await sweepArtifacts(root, { commands: [] });
    assert.equal(await readFile(join(first.path, "proof.txt"), "utf8"), "authored bytes: old\n");
    const recovered = (await artifactStatus(root)).entries.find((entry) => entry.id === first.id);
    assert.equal(recovered.state, "complete");
    assert(recovered.pins.includes("restored"));
    assert.equal(
      JSON.parse(await readFile(join(interrupted.batch, "manifest.json"), "utf8")).entries[0].state,
      "restored",
    );
  }));

test("content hashes detect same-size edits with restored timestamps and external scope is bounded", async () =>
  fixture(async ({ root, desktop }) => {
    const first = await three(root),
      file = join(first.path, "proof.txt"),
      before = await stat(file);
    await writeFile(file, "X".repeat(before.size));
    await utimes(file, before.atime, before.mtime);
    assert(
      (await sweepArtifacts(root, { commands: [] })).results.find((x) => x.id === first.id).reason.includes("changed"),
    );
    await assert.rejects(
      beginArtifact({ root, path: join(desktop, "archive-not-owned"), kind: "runtime-bundle", group: "x" }),
      /direct siblings/,
    );
    await rm(join(root, ".local/artifacts/config.json"));
    assert((await initializeArtifacts(root, desktop)).trash.endsWith("Project Trash"));
  }));

test("an OS transaction lock is released after its owning process crashes", async () =>
  fixture(async ({ root }) => {
    const database = join(root, ".local/artifacts/operation.sqlite");
    const occupied = join(root, ".local/managed-artifacts/occupied");
    await mkdir(occupied, { recursive: true });
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {DatabaseSync} from "node:sqlite";const db=new DatabaseSync(process.argv[1]);db.exec("BEGIN IMMEDIATE");console.log("locked");process.stdin.resume();',
        database,
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const closed = new Promise((done) => child.once("close", done));
    try {
      await new Promise((done, reject) => {
        child.stdout.once("data", done);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Lock fixture exited early")));
      });
      await assert.rejects(
        beginArtifact({ root, path: occupied, kind: "verification", group: "test", reserveOnly: true }),
        /EEXIST/,
      );
      child.kill();
      await closed;
      assert.equal((await artifactStatus(root)).entries.length, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await closed;
      }
    }
  }));

test("a same-process waiter yields to an async lock holder instead of blocking the event loop", async () =>
  fixture(async ({ root }) => {
    const holderPath = join(root, ".local/managed-artifacts/lock-holder");
    const entry = await beginArtifact({ root, path: holderPath, kind: "runtime-proof", group: "lock-contention" });
    await writeFile(join(holderPath, "proof.txt"), "authored bytes: lock holder\n");
    let release, entered;
    const held = new Promise((resolve) => (entered = resolve));
    const gate = new Promise((resolve) => (release = resolve));
    const holder = finishArtifact(root, entry.id, "passed", {
      beforeRetirement: async () => {
        entered();
        await gate;
      },
    });
    await held;
    let failure,
      settled = false;
    const waiter = beginArtifact({
      root,
      path: join(root, ".local/managed-artifacts/lock-waiter"),
      kind: "verification",
      group: "lock-contention",
    }).then(
      (result) => {
        settled = true;
        return result;
      },
      (error) => {
        failure = error;
      },
    );
    let ticks = 0,
      assertion;
    const timer = setInterval(() => (ticks += 1), 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 140));
      assert.equal(settled, false, "waiter acquired while the first callback still held the lock");
      assert.equal(failure, undefined, failure?.message);
      assert(ticks >= 3, "waiter blocked the event loop while the lock holder awaited I/O");
    } catch (error) {
      assertion = error;
    }
    clearInterval(timer);
    release();
    const [finished, waiting] = await Promise.all([holder, waiter]);
    assert.equal(failure, undefined, failure?.message);
    if (assertion) throw assertion;
    assert.equal(finished.status, "passed");
    assert.equal(waiting?.state, "running");
  }));

test("a child-process lock holder is retried asynchronously and then released", async () =>
  fixture(async ({ root }) => {
    const database = join(root, ".local/artifacts/operation.sqlite");
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import {DatabaseSync} from "node:sqlite";const db=new DatabaseSync(process.argv[1]);db.exec("BEGIN IMMEDIATE");console.log("locked");process.stdin.once("data",()=>{db.exec("ROLLBACK");db.close();process.exit(0)});process.stdin.resume();',
        database,
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const closed = new Promise((done) => child.once("close", done));
    try {
      await new Promise((done, reject) => {
        child.stdout.once("data", done);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Lock fixture exited early")));
      });
      let failure,
        settled = false;
      const waiter = beginArtifact({
        root,
        path: join(root, ".local/managed-artifacts/child-lock-waiter"),
        kind: "verification",
        group: "lock-contention",
      }).then(
        (result) => {
          settled = true;
          return result;
        },
        (error) => {
          failure = error;
        },
      );
      let ticks = 0,
        assertion;
      const timer = setInterval(() => (ticks += 1), 20);
      try {
        await new Promise((resolve) => setTimeout(resolve, 140));
        assert.equal(settled, false, "waiter acquired while the child still held the lock");
        assert.equal(failure, undefined, failure?.message);
        assert(ticks >= 3, "waiter blocked the event loop while the child held the lock");
      } catch (error) {
        assertion = error;
      }
      clearInterval(timer);
      child.stdin.end("release\n");
      const waiting = await waiter;
      await closed;
      assert.equal(failure, undefined, failure?.message);
      if (assertion) throw assertion;
      assert.equal(waiting?.state, "running");
      assert((await artifactStatus(root)).entries.some((candidate) => candidate.id === waiting.id));
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await closed;
      }
    }
  }));

test("a non-contention SQLite failure is not retried", async () =>
  fixture(async ({ root }) => {
    await writeFile(join(root, ".local/artifacts/operation.sqlite"), "authored corrupt lock fixture");
    const started = Date.now();
    await assert.rejects(artifactStatus(root), /not a database/i);
    assert(Date.now() - started < 5000, "non-BUSY SQLite errors must fail without retry delay");
  }));

test("producer tracking records purpose at closure without a blanket walkthrough gate", async () =>
  fixture(async ({ root, parent }) => {
    const path = join(root, ".local/managed-artifacts/producer"),
      entry = join(parent, "producer.mjs");
    await writeFile(
      entry,
      'import {mkdir,writeFile} from "node:fs/promises";import{dirname,join}from"node:path";const p=process.argv[2];await mkdir(dirname(p),{recursive:true});await mkdir(p);await writeFile(join(p,"closed.txt"),"authored");',
    );
    assert.equal(
      await runManagedProducer({ root, path, kind: "verification", group: "producer", entry, args: [path] }),
      0,
    );
    const artifact = (await artifactStatus(root)).entries[0];
    assert.equal(artifact.status, "passed");
    assert.deepEqual(artifact.gates, []);
    assert.equal(artifact.lifecycle.releaseWhen, "rolling-results");
    assert.equal(artifact.lifecycle.ownerTicket, "workflow:verification");
    assert.equal((await sweepArtifacts(root, { commands: [] })).results[0].reason, "retained recent result");
  }));

test("corrupt journals and restoration records cannot redirect filesystem writes", async () =>
  fixture(async ({ root, parent }) => {
    const first = await three(root);
    const result = await sweepArtifacts(root, {
      commands: [],
      afterMove: () => {
        throw new Error("Injected interruption");
      },
    });
    const file = join(root, ".local/artifacts/index.json"),
      index = JSON.parse(await readFile(file, "utf8"));
    const entry = index.entries.find((e) => e.id === first.id),
      realBatch = entry.batch;
    entry.batch = parent;
    await writeFile(file, JSON.stringify(index));
    await assert.rejects(sweepArtifacts(root, { commands: [] }), /journal batch/);
    await assert.rejects(access(join(parent, "manifest.json")));
    entry.batch = realBatch;
    await writeFile(file, JSON.stringify(index));
    await sweepArtifacts(root, { commands: [] });
    const recovered = JSON.parse(await readFile(file, "utf8"));
    recovered.entries.find((e) => e.id === first.id).path = join(parent, "foreign");
    await writeFile(file, JSON.stringify(recovered));
    const receiptPath = join(result.batch, "manifest.json"),
      receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    receipt.entries[0].original = join(parent, "foreign");
    await writeFile(receiptPath, JSON.stringify(receipt));
    await assert.rejects(restoreBatch(root, result.batch), /External artifacts/);
    await assert.rejects(access(join(parent, "foreign")));
  }));

// D101: failure and closed acceptance are separate from retaining obsolete payloads.
test("closed proof failures are voided immediately while real dependencies and selected data remain protected", async () =>
  fixture(async ({ root }) => {
    const failed = await output(root, "failed-proof", { kind: "runtime-proof", status: "failed" });
    const first = await sweepArtifacts(root, { commands: [] });
    assert.equal(first.results.find((e) => e.id === failed.id).action, "moved");
    const entry = (await artifactStatus(root)).entries.find((e) => e.id === failed.id);
    assert.equal(entry.disposition.decision, "ready-for-deletion");
    assert.equal(entry.disposition.currentPath, entry.destination);
    const manifest = JSON.parse(await readFile(join(first.batch, "manifest.json"), "utf8"));
    assert.equal(manifest.entries[0].decision, "SAFE TO DELETE");
    const needed = await output(root, "needed", { kind: "runtime-input" });
    const consumer = await output(root, "consumer", { kind: "runtime-bundle", dependencies: [needed.path] });
    await retireArtifact(root, needed.id, "Old consumer thought finished; dependency guard must still win");
    assert.match(
      (await sweepArtifacts(root, { commands: [] })).results.find((e) => e.id === needed.id).reason,
      /referenced/,
    );
    await writeFile(
      join(root, ".local/application-selection.json"),
      JSON.stringify({ checkpoint: { path: join(consumer.path, "restoration.json") } }),
    );
    await retireArtifact(root, consumer.id, "A retirement proposal cannot override live selection");
    assert.match(
      (await sweepArtifacts(root, { commands: [] })).results.find((e) => e.id === consumer.id).reason,
      /selected/,
    );
  }));

test("explicit obsolete review supersedes historical pins without accepting the walkthrough and restore resets retirement", async () =>
  fixture(async ({ root }) => {
    const old = await output(root, "obsolete", { kind: "runtime-bundle", gates: ["personal-walkthrough"] });
    await setArtifactPin(root, old.id, "historical candidate");
    await retireArtifact(root, old.id, "Superseded candidate; no current consumer needs this output");
    const result = await sweepArtifacts(root, { commands: [] });
    assert.equal(result.results.find((e) => e.id === old.id).action, "moved");
    assert.notEqual((await artifactStatus(root)).gates["personal-walkthrough"]?.accepted, true);
    await restoreBatch(root, result.batch);
    const restored = (await artifactStatus(root)).entries.find((e) => e.id === old.id);
    assert.equal(restored.retirement, undefined);
    assert(restored.pins.includes("restored"));
    await assert.rejects(retireArtifact(root, "foreign", "not ours"), /owned/);
    const running = await beginArtifact({
      root,
      path: join(root, ".local/managed-artifacts/running-93"),
      kind: "verification",
      group: "run",
    });
    await assert.rejects(retireArtifact(root, running.id, "still running"), /closed/);
  }));

test("reviewed moved custody requires exact producer identity and contents inside owned Desktop Trash", async () =>
  fixture(async ({ root, desktop }) => {
    const old = await output(root, "moved-history", { kind: "runtime-bundle" });
    const destination = join(desktop, "Project Trash", "moved-history");
    await assert.rejects(recordArtifactCustody(root, old.id, destination, "obsolete"), /absent/);
    const { rename, cp } = await import("node:fs/promises");
    await cp(old.path, destination, { recursive: true });
    await rm(old.path, { recursive: true });
    await assert.rejects(recordArtifactCustody(root, old.id, destination, "obsolete"), /identity/);
    await rm(destination, { recursive: true });
    // A second fixture exercises actual same-volume rename, preserving original identity.
    const actual = await output(root, "actual-custody", { kind: "runtime-bundle" });
    const at = join(desktop, "Project Trash", "actual-custody");
    await rename(actual.path, at);
    const result = await recordArtifactCustody(
      root,
      actual.id,
      at,
      "Completed old test; no current operational purpose",
    );
    assert.equal(result.decision, "ready-for-deletion");
    const e = (await artifactStatus(root)).entries.find((e) => e.id === actual.id);
    assert.equal(e.state, "quarantined");
    assert.equal(e.custody.path, at);
    assert.notEqual((await artifactStatus(root)).gates["personal-walkthrough"]?.accepted, true);
  }));

test("lifecycle validation precedes output creation and budget overruns are explicit", async () =>
  fixture(async ({ root }) => {
    const path = join(root, ".local/managed-artifacts/bad-policy");
    await assert.rejects(beginArtifact({ root, path, kind: "verification", group: "x", lifecycle: {} }), /ownerTicket/);
    await assert.rejects(access(path));
    const large = await output(root, "over-budget", {
      lifecycle: {
        ownerTicket: "IA-93",
        producer: "authored-test",
        purpose: "Small disposable proof",
        byteBudget: 1,
        releaseWhen: "producer-closed",
      },
    });
    const entry = (await artifactStatus(root)).entries.find((e) => e.id === large.id);
    assert.equal(entry.disposition.budgetExceeded, true);
    await sweepArtifacts(root, { commands: [] });
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === large.id).state, "quarantined");
  }));

test("retired dependency cycles release together only after every real consumer ends", async () =>
  fixture(async ({ root }) => {
    const bPath = join(root, ".local/managed-artifacts/cycle-b");
    const a = await output(root, "cycle-a", { kind: "runtime-bundle", dependencies: [bPath] });
    const b = await output(root, "cycle-b", { kind: "runtime-bundle", dependencies: [a.path] });
    const consumer = await output(root, "cycle-consumer", { kind: "runtime-bundle", dependencies: [a.path] });
    await writeFile(
      join(root, ".local/application-selection.json"),
      JSON.stringify({ checkpoint: { path: join(consumer.path, "restoration.json") } }),
    );
    for (const e of [a, b, consumer])
      await retireArtifact(root, e.id, "Superseded outputs; selection must still protect required closure");
    const protectedResult = await sweepArtifacts(root, { commands: [] });
    for (const e of [a, b]) assert.match(protectedResult.results.find((r) => r.id === e.id).reason, /referenced/);
    await access(join(b.path, "proof.txt"));
    await writeFile(join(root, ".local/application-selection.json"), "{}");
    const released = await sweepArtifacts(root, { commands: [] });
    assert.equal(released.results.filter((r) => r.action === "moved").length, 3);
  }));

test("malformed retirement cannot bypass an explicit pin or actual acceptance gate", async () =>
  fixture(async ({ root }) => {
    const e = await output(root, "bad-retirement", { kind: "runtime-proof", gates: ["personal-walkthrough"] });
    await setArtifactPin(root, e.id, "Current investigation still needs this payload");
    const path = join(root, ".local/artifacts/index.json");
    const index = JSON.parse(await readFile(path, "utf8"));
    index.entries.find((item) => item.id === e.id).retirement = {};
    await writeFile(path, JSON.stringify(index));
    assert.match((await sweepArtifacts(root, { commands: [] })).results[0].reason, /pinned/);
    await access(join(e.path, "proof.txt"));
  }));

test("manually moved inputs cannot be cleared while a retained consumer still needs them", async () =>
  fixture(async ({ root, desktop }) => {
    const input = await output(root, "custody-input", { kind: "runtime-input" });
    const consumer = await output(root, "custody-consumer", { kind: "runtime-bundle", dependencies: [input.path] });
    await setArtifactPin(root, consumer.id, "Current proof needs its only input");
    const destination = join(desktop, "Project Trash", "custody-input");
    const { rename } = await import("node:fs/promises");
    await rename(input.path, destination);
    await assert.rejects(
      recordArtifactCustody(root, input.id, destination, "Old input thought obsolete"),
      /still required.*referenced/,
    );
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === input.id).state, "complete");
    await access(join(destination, "proof.txt"));
    await retireArtifact(root, consumer.id, "Current proof finished; no later consumer remains");
    assert.equal(
      (await recordArtifactCustody(root, input.id, destination, "Consumer finished; input now obsolete")).decision,
      "ready-for-deletion",
    );
  }));

test("a producer may retry a never-created output after terminal failure", async () =>
  fixture(async ({ root }) => {
    const path = join(root, ".local/managed-artifacts/retry-after-no-output");
    const first = await beginArtifact({ root, path, kind: "runtime-proof", group: "retry", reserveOnly: true });
    assert.equal((await finishArtifact(root, first.id, "failed")).state, "absent");
    const retry = await beginArtifact({ root, path, kind: "runtime-proof", group: "retry", reserveOnly: true });
    assert.notEqual(retry.id, first.id);
    await mkdir(join(root, ".local/managed-artifacts"), { recursive: true });
    await mkdir(path);
    await writeFile(join(path, "proof.txt"), "authored corrected producer");
    await finishArtifact(root, retry.id);
    assert.equal((await sweepArtifacts(root, { commands: [] })).results.find((e) => e.id === retry.id).action, "moved");
  }));

test("a finished producer controller cannot retain its own disposable output through argv", async () =>
  fixture(async ({ root, parent }) => {
    const path = join(root, ".local/managed-artifacts/controller-output");
    const entry = join(parent, "producer-child.mjs"),
      controller = join(parent, "producer-controller.mjs");
    await writeFile(
      entry,
      'import{mkdir,writeFile}from"node:fs/promises";import{dirname,join}from"node:path";const p=process.argv[2];await mkdir(dirname(p),{recursive:true});await mkdir(p);await writeFile(join(p,"proof.txt"),"authored");',
    );
    await writeFile(
      controller,
      `import{runManagedProducer}from ${JSON.stringify(new URL("./artifact-run.mjs", import.meta.url).href)};process.exitCode=await runManagedProducer({root:process.argv[2],path:process.argv[3],kind:"runtime-proof",group:"closed-controller",entry:process.argv[4],args:[process.argv[3]]});`,
    );
    const child = spawn(process.execPath, [controller, root, path, entry], { stdio: "pipe", windowsHide: true });
    let output = "";
    child.stdout.on("data", (b) => (output += b));
    child.stderr.on("data", (b) => (output += b));
    const code = await new Promise((done, reject) => {
      child.once("error", reject);
      child.once("close", done);
    });
    assert.equal(code, 0, output);
    const e = (await artifactStatus(root)).entries.find((e) => e.path === path);
    assert.equal(e.state, "quarantined", output);
    await assert.rejects(access(path));
  }));

test("batch retirement validates the entire list before publishing any release", async () =>
  fixture(async ({ root }) => {
    const a = await output(root, "batch-a", { kind: "runtime-bundle" });
    const b = await output(root, "batch-b", { kind: "runtime-bundle" });
    await assert.rejects(retireArtifacts(root, [a.id, "foreign"], "Obsolete batch"), /closed owned/);
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === a.id).retirement, undefined);
    await assert.rejects(retireArtifacts(root, [a.id, a.id], "Obsolete batch"), /unique/);
    assert.equal((await retireArtifacts(root, [a.id, b.id], "Both consumers finished")).length, 2);
    assert.equal((await sweepArtifacts(root, { commands: [] })).results.filter((e) => e.action === "moved").length, 2);
  }));

// IA-151: the Desktop Trash is a pure dumping ground. Only the folder itself is
// checked; nothing inside it is read, required or owned by a marker.
test("emptying or deleting the Desktop Trash between commands never breaks status, init, maintenance or a sweep; only a move recreates it", async () =>
  fixture(async ({ root, desktop }) => {
    const trash = join(desktop, "Project Trash");
    const a = await output(root, "cleared-a", { kind: "runtime-proof" });
    const first = await sweepArtifacts(root, { commands: [] });
    assert.equal(first.results.find((x) => x.id === a.id).action, "moved");
    // The user empties the folder by hand.
    await rm(first.batch, { recursive: true });
    assert.deepEqual(await readdir(trash), ["SAFE TO DELETE"]);
    assert.deepEqual(await readdir(join(trash, "SAFE TO DELETE")), []);
    assert.equal((await initializeArtifacts(root, desktop)).trash.toLowerCase(), trash.toLowerCase());
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === a.id).state, "quarantined");
    assert.equal((await maintainArtifacts(root, () => {})).error, undefined);
    // The user deletes the folder itself. Commands that move nothing leave it absent.
    await rm(trash, { recursive: true });
    await initializeArtifacts(root, desktop);
    await artifactStatus(root);
    assert.equal((await sweepArtifacts(root, { dryRun: true, commands: [] })).results.length, 0);
    assert.equal((await maintainArtifacts(root, () => {})).error, undefined);
    await assert.rejects(access(trash));
    // The old recovery command is a harmless alias and needs no recovery.
    await mkdir(join(root, "scripts"));
    for (const file of [
      "artifacts.mjs",
      "artifact-disposition.mjs",
      "artifact-delete-access.mjs",
      "local-audit.mjs",
      "safe-to-delete.mjs",
    ])
      await writeFile(join(root, "scripts", file), await readFile(new URL(file, import.meta.url)));
    const cli = spawnSync(process.execPath, [join(root, "scripts/artifacts.mjs"), "recover-empty-trash"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).trash.toLowerCase(), trash.toLowerCase());
    await assert.rejects(access(trash));
    // The next real move recreates the folder with no ownership dispute.
    const b = await output(root, "cleared-b", { kind: "runtime-proof" });
    const second = await sweepArtifacts(root, { commands: [] });
    const moved = second.results.find((x) => x.id === b.id);
    assert.equal(moved.action, "moved", JSON.stringify(moved));
    assert.equal(await readFile(join(moved.destination, "proof.txt"), "utf8"), "authored bytes: cleared-b\n");
    // Restoring a batch the user already cleared says so instead of crashing.
    await assert.rejects(restoreBatch(root, first.batch), /no longer in the Desktop Trash/);
  }));

test("a missing Desktop is tolerated by status and refused with a clear error by a move", () =>
  fixture(async ({ root, desktop }) => {
    const a = await output(root, "missing-desktop", { kind: "runtime-proof" });
    await rm(desktop, { recursive: true });
    // The Trash is created lazily, so status and setup tolerate the absent pair.
    await initializeArtifacts(root, desktop);
    await artifactStatus(root);
    // A move names the missing parent instead of surfacing a raw ENOENT.
    const result = await sweepArtifacts(root, { commands: [] });
    const blocked = result.results.find((x) => x.id === a.id);
    assert.equal(blocked.action, "blocked");
    assert.match(blocked.reason, /parent is missing/);
    await assert.rejects(ensureSafeToDeleteDirectory(join(desktop, "Project Trash")), /parent is missing/);
    await assert.rejects(access(join(desktop, "Project Trash")));
  }));

test("the SAFE TO DELETE folder is created on the first move, reused, and regenerated after the user deletes it", async () =>
  fixture(async ({ root, desktop }) => {
    const trash = join(desktop, "Project Trash"),
      safe = join(trash, "SAFE TO DELETE");
    // Missing before anything needs it: setup and a dry run create nothing.
    await assert.rejects(access(safe));
    await sweepArtifacts(root, { dryRun: true, commands: [] });
    await assert.rejects(access(safe));

    const first = await output(root, "safe-first", { kind: "runtime-proof" });
    const firstSweep = await sweepArtifacts(root, { commands: [] });
    const firstMoved = firstSweep.results.find((x) => x.id === first.id);
    assert.equal(firstMoved.action, "moved", JSON.stringify(firstMoved));
    assert.equal((await stat(safe)).isDirectory(), true);
    assert.equal(dirname(firstSweep.batch), safe);
    assert(contains(safe, firstMoved.destination));
    assert.deepEqual(await readdir(trash), ["SAFE TO DELETE"]);
    const manifest = JSON.parse(await readFile(join(firstSweep.batch, "manifest.json"), "utf8"));
    assert.equal(manifest.entries.find((x) => x.id === first.id).destination, firstMoved.destination);
    const firstEntry = (await artifactStatus(root)).entries.find((e) => e.id === first.id);
    assert.equal(firstEntry.state, "quarantined");
    assert.equal(firstEntry.batch, firstSweep.batch);
    assert.equal(firstEntry.destination, firstMoved.destination);

    // The user pre-creates the folder with an unrelated file: reuse it and touch nothing.
    const sentinel = join(safe, "authored-foreign.txt");
    await writeFile(sentinel, "user bytes");
    const before = await stat(safe, { bigint: true });
    const second = await output(root, "safe-reused", { kind: "runtime-proof" });
    const secondSweep = await sweepArtifacts(root, { commands: [] });
    const secondMoved = secondSweep.results.find((x) => x.id === second.id);
    assert.equal(secondMoved.action, "moved", JSON.stringify(secondMoved));
    assert.equal((await stat(safe, { bigint: true })).ino, before.ino);
    assert.equal(await readFile(sentinel, "utf8"), "user bytes");
    assert.equal(dirname(secondSweep.batch), safe);

    // The user deletes the whole folder between moves: the next move regenerates it.
    await rm(safe, { recursive: true });
    const third = await output(root, "safe-regenerated", { kind: "runtime-proof" });
    const thirdSweep = await sweepArtifacts(root, { commands: [] });
    const thirdMoved = thirdSweep.results.find((x) => x.id === third.id);
    assert.equal(thirdMoved.action, "moved", JSON.stringify(thirdMoved));
    assert.equal((await stat(safe)).isDirectory(), true);
    await assert.rejects(access(sentinel));
    assert.equal(dirname(thirdSweep.batch), safe);
    assert.deepEqual(await readdir(trash), ["SAFE TO DELETE"]);
  }));

test("a file or link named SAFE TO DELETE refuses every move without touching its target", async () =>
  fixture(async ({ root, desktop, parent }) => {
    const trash = join(desktop, "Project Trash"),
      safe = join(trash, "SAFE TO DELETE"),
      target = join(parent, "safe-link-target");
    await writeFile(safe, "not a folder");
    const first = await output(root, "safe-file-refused", { kind: "runtime-proof" });
    const blocked = await sweepArtifacts(root, { commands: [] });
    const firstResult = blocked.results.find((x) => x.id === first.id);
    assert.equal(firstResult.action, "blocked");
    assert.match(firstResult.reason, /not a plain directory/);
    await access(join(first.path, "proof.txt"));
    assert.equal(await readFile(safe, "utf8"), "not a folder");

    await rm(safe);
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "authored link target");
    await symlink(target, safe, process.platform === "win32" ? "junction" : "dir");
    const second = await output(root, "safe-link-refused", { kind: "runtime-proof" });
    const linked = await sweepArtifacts(root, { commands: [] });
    const secondResult = linked.results.find((x) => x.id === second.id);
    assert.equal(secondResult.action, "blocked");
    assert.match(secondResult.reason, /Linked|not a plain directory/);
    assert.deepEqual(await readdir(target), ["keep.txt"]);
    assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "authored link target");
    await access(join(second.path, "proof.txt"));
  }));

// #216: D105 checks the owned folders, not every ancestor of a redirected profile.
test("a linked ancestor of the Trash root is accepted while the owned folders stay checked", async () => {
  const base = await fsPromises.realpath(await mkdtemp(join(tmpdir(), "archive-safe-to-delete-")));
  try {
    const real = join(base, "real"),
      alias = join(base, "alias"),
      linkType = process.platform === "win32" ? "junction" : "dir";
    await mkdir(real);
    await symlink(real, alias, linkType);
    const trash = join(alias, "Project Trash"),
      safe = join(trash, "SAFE TO DELETE");
    assert.equal(await ensureSafeToDeleteDirectory(trash), safe);
    assert.equal((await stat(safe)).isDirectory(), true);
    assert.deepEqual(await readdir(real), ["Project Trash"]);

    const linkedTrash = join(base, "linked-trash");
    await symlink(real, linkedTrash, linkType);
    await assert.rejects(ensureSafeToDeleteDirectory(linkedTrash), /Trash root is not a plain directory/);

    const plainTrash = join(base, "plain-trash");
    await mkdir(plainTrash);
    await symlink(real, join(plainTrash, "SAFE TO DELETE"), linkType);
    await assert.rejects(ensureSafeToDeleteDirectory(plainTrash), /SAFE TO DELETE is not a plain directory/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// #216 review: a linked ancestor stays allowed, but it must not redirect the Trash into the repository.
test("a redirected Trash ancestor that resolves inside the repository is refused before creating it", () =>
  fixture(async ({ root, parent }) => {
    const inside = join(root, "redirected-trash"),
      alias = join(parent, "trash-alias"),
      linkType = process.platform === "win32" ? "junction" : "dir";
    await mkdir(inside);
    await symlink(inside, alias, linkType);
    try {
      const configPath = join(root, ".local", "artifacts", "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      config.trash = join(alias, "Project Trash");
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
      await assert.rejects(artifactStatus(root), /outside the repository/);
      await assert.rejects(access(join(inside, "Project Trash")));
    } finally {
      // Remove the alias itself; a Windows junction must not be followed.
      const info = await fsPromises.lstat(alias).catch(() => undefined);
      if (info?.isSymbolicLink()) await rm(alias, { force: true });
      else if (info) await fsPromises.rmdir(alias);
    }
  }));

test("the SAFE TO DELETE helper returns an absolute path for relative input", async () => {
  const base = await fsPromises.realpath(await mkdtemp(join(tmpdir(), "archive-safe-relative-")));
  try {
    const relativeTrash = relative(process.cwd(), join(base, "Project Trash"));
    const safe = await ensureSafeToDeleteDirectory(relativeTrash);
    assert.equal(safe, join(base, "Project Trash", "SAFE TO DELETE"));
    assert.equal((await stat(safe)).isDirectory(), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a file racing into the SAFE TO DELETE name is refused after an EEXIST mkdir", async () => {
  const base = await fsPromises.realpath(await mkdtemp(join(tmpdir(), "archive-safe-race-"))),
    trash = join(base, "Project Trash"),
    safe = join(trash, "SAFE TO DELETE"),
    originalMkdir = fsPromises.mkdir;
  mock.method(fsPromises, "mkdir", async function (path, ...rest) {
    if (path === safe) await writeFile(path, "racing file");
    return originalMkdir.call(this, path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ensureSafeToDeleteDirectory(trash), /SAFE TO DELETE is not a plain directory/);
    assert.equal(await readFile(safe, "utf8"), "racing file");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    await rm(base, { recursive: true, force: true });
  }
});

test("recovery and restoration accept a legacy batch stored directly in the Trash root", async () =>
  fixture(async ({ root, desktop }) => {
    const entry = await output(root, "legacy-recover", { kind: "runtime-proof" });
    await sweepArtifacts(root, {
      commands: [],
      afterMove: (e) => {
        if (e.id === entry.id) throw new Error("Injected interrupted publication");
      },
    });
    const journal = (await artifactStatus(root)).entries.find((e) => e.id === entry.id);
    assert.equal(journal.state, "moving");
    const legacy = await legacyBatch(root, desktop, journal);
    await sweepArtifacts(root, { commands: [] });
    const recovered = (await artifactStatus(root)).entries.find((e) => e.id === entry.id);
    assert.equal(recovered.state, "quarantined");
    assert.equal(recovered.batch, legacy.batch);
    assert.equal(recovered.destination, legacy.destination);
    assert.equal(await readFile(join(legacy.destination, "proof.txt"), "utf8"), "authored bytes: legacy-recover\n");
    const receipt = JSON.parse(await readFile(join(legacy.batch, "manifest.json"), "utf8")).entries.find(
      (e) => e.id === entry.id,
    );
    assert.equal(receipt.state, "quarantined");
    // restoreBatch has no separate parent check: it accepts the same legacy batch.
    assert.equal((await restoreBatch(root, legacy.batch)).restored, true);
    assert.equal(await readFile(join(entry.path, "proof.txt"), "utf8"), "authored bytes: legacy-recover\n");
  }));

test("absent acknowledgement accepts a legacy batch stored directly in the Trash root", async () =>
  fixture(async ({ root, desktop }) => {
    const journal = await purgedJournal(root, "legacy-ack");
    const legacy = await legacyBatch(root, desktop, journal);
    const disposition = await acknowledgeAbsentArtifact(root, journal.id, "Authored legacy checked absence");
    assert.equal(disposition.decision, "absent");
    const entry = (await artifactStatus(root)).entries.find((e) => e.id === journal.id);
    assert.equal(entry.state, "absent");
    assert.equal(entry.batch, legacy.batch);
    const receipt = JSON.parse(await readFile(join(legacy.batch, "manifest.json"), "utf8")).entries.find(
      (e) => e.id === journal.id,
    );
    assert.equal(receipt.state, "absent-acknowledged");
  }));

test("foreign files, markers and folders in the Desktop Trash are never an error and are never touched", async () =>
  fixture(async ({ root, desktop, parent }) => {
    const trash = join(desktop, "Project Trash"),
      stranger = join(trash, "someone elses folder");
    await writeFile(join(trash, ".archive-trash.json"), "{not json");
    await writeFile(join(trash, "READ ME.txt"), "not ours");
    await mkdir(stranger);
    await writeFile(join(stranger, "note.txt"), "keep");
    await initializeArtifacts(root, desktop);
    await artifactStatus(root);
    const a = await output(root, "foreign-ok", { kind: "runtime-proof" });
    const result = await sweepArtifacts(root, { commands: [] });
    assert.equal(result.results.find((x) => x.id === a.id).action, "moved");
    assert.equal(await readFile(join(trash, ".archive-trash.json"), "utf8"), "{not json");
    assert.equal(await readFile(join(trash, "READ ME.txt"), "utf8"), "not ours");
    assert.equal(await readFile(join(stranger, "note.txt"), "utf8"), "keep");
    // First-run setup also adopts a nonempty folder without writing a marker or readme into it.
    const root2 = join(parent, "repo2"),
      desktop2 = join(parent, "desktop2"),
      trash2 = join(desktop2, "Project Trash");
    await mkdir(root2);
    await mkdir(trash2, { recursive: true });
    await writeFile(join(trash2, "keep.txt"), "user bytes");
    assert.equal((await initializeArtifacts(root2, desktop2)).trash.toLowerCase(), trash2.toLowerCase());
    assert.deepEqual(await readdir(trash2), ["keep.txt"]);
  }));

test("a linked, repository-internal or non-directory Trash root is still refused without touching its target", async () =>
  fixture(async ({ root, desktop, parent }) => {
    const trash = join(desktop, "Project Trash"),
      target = join(parent, "linked-root");
    await rm(trash, { recursive: true });
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "linked authored bytes");
    await symlink(target, trash, process.platform === "win32" ? "junction" : "dir");
    const a = await output(root, "linked-refused", { kind: "runtime-proof" });
    await assert.rejects(initializeArtifacts(root, desktop), /Linked/);
    await assert.rejects(artifactStatus(root), /Linked/);
    await assert.rejects(sweepArtifacts(root, { commands: [] }), /Linked/);
    assert.deepEqual(await readdir(target), ["keep.txt"]);
    await access(a.path);
    await rm(trash);
    await writeFile(trash, "a file, not a folder");
    await assert.rejects(artifactStatus(root), /not a directory/);
    await rm(trash);
    const root3 = join(parent, "repo3"),
      inside = join(root3, "desk");
    await mkdir(inside, { recursive: true });
    await assert.rejects(initializeArtifacts(root3, inside), /outside the repository/);
    await assert.rejects(access(join(inside, "Project Trash")));
  }));

test("after a move no code lists or reads anything inside a Trash folder", async () =>
  fixture(async ({ root, desktop }) => {
    const trash = join(desktop, "Project Trash");
    const a = await output(root, "watched-a", { kind: "runtime-proof" });
    const first = await sweepArtifacts(root, { commands: [] });
    const movedA = first.results.find((x) => x.id === a.id);
    assert.equal(movedA.action, "moved");
    const reads = [];
    const watched = [
      [fsPromises, "readdir"],
      [fsPromises, "readFile"],
      [fsPromises, "opendir"],
      [nodeFs, "createReadStream"],
    ];
    for (const [owner, name] of watched) {
      const original = owner[name];
      mock.method(owner, name, function (path, ...rest) {
        if (typeof path === "string" && contains(trash, path)) reads.push(`${name}: ${path}`);
        return original.call(this, path, ...rest);
      });
    }
    // Stat-like calls are watched only inside the already moved batch (a new move legitimately checks its own paths).
    for (const name of ["lstat", "stat", "access", "realpath"]) {
      const original = fsPromises[name];
      mock.method(fsPromises, name, function (path, ...rest) {
        if (typeof path === "string" && contains(first.batch, path)) reads.push(`${name}: ${path}`);
        return original.call(this, path, ...rest);
      });
    }
    syncBuiltinESMExports();
    try {
      await initializeArtifacts(root, desktop);
      await artifactStatus(root);
      await sweepArtifacts(root, { dryRun: true, commands: [] });
      // A second move writes a new batch of its own but must read nothing already in Trash.
      const b = await output(root, "watched-b", { kind: "runtime-proof" });
      const second = await sweepArtifacts(root, { commands: [] });
      assert.equal(second.results.find((x) => x.id === b.id).action, "moved");
      assert.equal((await maintainArtifacts(root, () => {})).error, undefined);
      assert.deepEqual(reads, []);
      // Positive control: an explicit restore does read the batch, so the spy sees this module's calls.
      await restoreBatch(root, first.batch);
      assert(
        reads.some((entry) => entry.startsWith("readFile:")),
        "spy must observe restore reading its manifest",
      );
      assert(
        reads.some((entry) => entry.startsWith("lstat:")),
        "spy must observe restore inspecting the batch",
      );
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(join(a.path, "proof.txt"), "utf8"), "authored bytes: watched-a\n");
  }));

test("a payload that changes just before the move is held in place and never enters the Trash", async () =>
  fixture(async ({ root }) => {
    const a = await output(root, "changed-before-move", { kind: "runtime-proof" });
    const result = await sweepArtifacts(root, {
      commands: [],
      beforeMove: async () => writeFile(join(a.path, "proof.txt"), "changed after closure\n"),
    });
    const blocked = result.results.find((x) => x.id === a.id);
    assert.equal(blocked.action, "blocked", JSON.stringify(blocked));
    assert.match(blocked.reason, /changed/);
    assert.equal(await readFile(join(a.path, "proof.txt"), "utf8"), "changed after closure\n");
    assert.equal((await artifactStatus(root)).entries.find((e) => e.id === a.id).state, "complete");
  }));

// IA67: generic producers must leave an ordinary-user-deletable payload before
// the registry publishes eligibility and before the managed sweep reports SAFE.
const authoredBudget = 8 * 1024 ** 2;
const windows = process.platform === "win32";

function authoredLifecycle(producer, releaseWhen = "producer-closed") {
  return {
    ownerTicket: "IA-67",
    producer,
    purpose: "Authored disposable delete-access integration proof",
    byteBudget: authoredBudget,
    releaseWhen,
  };
}

async function sealAuthoredWindowsFile(path) {
  const safetyModule = new URL("../packages/data/scripts/catalog-conversion-safety.ts", import.meta.url).href;
  const script = `
    import { dirname } from "node:path";
    import { sealWindowsFile, guardWindowsDirectory } from ${JSON.stringify(safetyModule)};
    await sealWindowsFile(process.env.MTG_ARTIFACT_SEAL_PATH);
    await guardWindowsDirectory(dirname(process.env.MTG_ARTIFACT_SEAL_PATH));
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: projectRoot,
    env: { ...process.env, MTG_ARTIFACT_SEAL_PATH: path },
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(
    result.status,
    0,
    result.stderr || result.stdout || `exit ${result.status} signal ${result.signal} ${result.error?.message ?? ""}`,
  );
}

function nativeDeleteAccess(path, directory = false) {
  const script = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ArtifactDeleteProbe {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  public static bool CanDelete(string path, bool directory) {
    using (SafeFileHandle handle = CreateFileW(path, 0x00010000u, 0x00000007u, IntPtr.Zero, 3u, directory ? 0x02000000u : 0u, IntPtr.Zero)) return !handle.IsInvalid;
  }
}
'@
if ([ArtifactDeleteProbe]::CanDelete($env:MTG_ARTIFACT_DELETE_PATH, $env:MTG_ARTIFACT_DELETE_DIRECTORY -eq '1')) { exit 0 } else { exit 1 }`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    {
      env: {
        ...process.env,
        MTG_ARTIFACT_DELETE_PATH: path,
        MTG_ARTIFACT_DELETE_DIRECTORY: directory ? "1" : "0",
      },
      windowsHide: true,
      timeout: 120_000,
      encoding: "utf8",
    },
  );
  return result.status === 0;
}

async function authoredFiles(root, label) {
  const deep = join(root, "deep", "nested");
  await mkdir(deep, { recursive: true });
  const sealed = join(deep, "sealed.bin");
  const readonly = join(deep, "readonly.bin");
  await writeFile(sealed, `sealed authored ${label}\n`);
  await writeFile(readonly, `readonly authored ${label}\n`);
  await sealAuthoredWindowsFile(sealed);
  await chmod(readonly, 0o444);
  return { deep, sealed, readonly };
}

async function authoredSnapshot(paths) {
  const result = {};
  for (const path of paths) {
    result[path] = {
      mtimeNs: (await stat(path, { bigint: true })).mtimeNs,
      sha256: createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    };
  }
  return result;
}

test(
  "a generic producer output is prepared under finish and reaches SAFE without a producer hook",
  { skip: !windows },
  async () =>
    fixture(async ({ root }) => {
      const path = join(root, ".local/managed-artifacts/generic-deletable");
      const entry = await beginArtifact({
        root,
        path,
        kind: "runtime-proof",
        group: "generic-deletable",
        lifecycle: authoredLifecycle("artifacts.test.mjs"),
      });
      const files = await authoredFiles(path, "generic");
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      const before = await authoredSnapshot([files.sealed, files.readonly]);

      // No beforeRetirement callback: the shared preparation must be part of
      // the ordinary producer close for a terminal, ready output.
      await finishArtifact(root, entry.id, "passed");
      const complete = (await artifactStatus(root)).entries.find((candidate) => candidate.id === entry.id);
      assert.equal(complete.state, "complete");
      assert.equal(complete.status, "passed");
      assert.equal(complete.disposition.decision, "ready-for-deletion");
      assert.deepEqual(complete.lifecycle, authoredLifecycle("artifacts.test.mjs"));
      assert(JSON.stringify(complete.lifecycle).length <= 512, "registry lifecycle metadata stays compact");
      assert.equal(nativeDeleteAccess(files.sealed), true);
      assert.notEqual((await stat(files.readonly)).mode & 0o200, 0);
      assert.deepEqual(await authoredSnapshot([files.sealed, files.readonly]), before);

      const result = await sweepArtifacts(root, { commands: [] });
      const moved = result.results.find((candidate) => candidate.id === entry.id);
      assert.equal(moved.action, "moved", JSON.stringify(moved));
      const receipt = JSON.parse(await readFile(join(result.batch, "manifest.json"), "utf8")).entries.find(
        (candidate) => candidate.id === entry.id,
      );
      assert.equal(receipt.decision, "SAFE TO DELETE");
      await assert.rejects(access(path));
      // Authored disposable cleanup, after SAFE: ordinary user rm with no
      // elevation. This is the user-visible deletability proof, not a new
      // post-move payload inspection.
      await rm(moved.destination, { recursive: true });
      await assert.rejects(access(moved.destination));
    }),
);

test(
  "a failed unretirable close leaves the producer running, source protected and no SAFE receipt",
  { skip: !windows },
  async () =>
    fixture(async ({ root, desktop }) => {
      const path = join(root, ".local/managed-artifacts/close-failure");
      const entry = await beginArtifact({
        root,
        path,
        kind: "runtime-proof",
        group: "close-failure",
        lifecycle: authoredLifecycle("artifacts.test.mjs"),
      });
      const files = await authoredFiles(path, "failure");
      const plain = join(files.deep, "plain.bin");
      await writeFile(plain, "plain authored failure\n");
      const hardlink = join(files.deep, "hardlinked.bin");
      await link(plain, hardlink);
      const before = await authoredSnapshot([files.sealed, files.readonly]);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);

      await assert.rejects(finishArtifact(root, entry.id, "passed"), /link|hardlink|special|refus/i);
      const retained = (await artifactStatus(root)).entries.find((candidate) => candidate.id === entry.id);
      assert.equal(retained.state, "running");
      assert.equal(retained.disposition, undefined);
      assert.equal(retained.destination, undefined);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);
      assert.deepEqual(await authoredSnapshot([files.sealed, files.readonly]), before);
      await access(join(path, "deep", "nested", "sealed.bin"));
      assert.deepEqual(await readdir(join(desktop, "Project Trash")), []);

      // Remove only the authored hardlink; the same producer can now close and
      // the shared preparation makes the exact root deletable before SAFE.
      await rm(hardlink);
      await finishArtifact(root, entry.id, "failed");
      assert.equal(nativeDeleteAccess(files.sealed), true);
      const result = await sweepArtifacts(root, { commands: [] });
      const moved = result.results.find((candidate) => candidate.id === entry.id);
      assert.equal(moved.action, "moved", JSON.stringify(moved));
      await rm(moved.destination, { recursive: true });
      await assert.rejects(access(moved.destination));
    }),
);

test(
  "selected, pinned and active holds never change ACLs or attributes and only release at the real move",
  { skip: !windows },
  async () =>
    fixture(async ({ root }) => {
      const path = join(root, ".local/managed-artifacts/selected-hold");
      const entry = await beginArtifact({
        root,
        path,
        kind: "runtime-proof",
        group: "selected-hold",
        lifecycle: authoredLifecycle("artifacts.test.mjs"),
      });
      const files = await authoredFiles(path, "selected");
      await writeFile(
        join(root, ".local/application-selection.json"),
        JSON.stringify({ checkpoint: { path: join(path, "restoration.json") } }),
      );
      await finishArtifact(root, entry.id, "passed");
      const selectedEntry = (await artifactStatus(root)).entries.find((candidate) => candidate.id === entry.id);
      assert.equal(selectedEntry.state, "complete");
      assert.notEqual(selectedEntry.disposition.decision, "ready-for-deletion");
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);

      const selected = await sweepArtifacts(root, { commands: [] });
      assert.equal(selected.results.find((candidate) => candidate.id === entry.id).action, "hold");
      assert.match(selected.results.find((candidate) => candidate.id === entry.id).reason, /selected/);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);

      await writeFile(join(root, ".local/application-selection.json"), "{}");
      await setArtifactPin(root, entry.id, "Authored hold proof");
      const pinned = await sweepArtifacts(root, { commands: [] });
      assert.equal(pinned.results.find((candidate) => candidate.id === entry.id).action, "hold");
      assert.match(pinned.results.find((candidate) => candidate.id === entry.id).reason, /pinned/);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);
      await setArtifactPin(root, entry.id, "Authored hold proof", false);

      const active = await sweepArtifacts(root, { commands: [`node ${path.replaceAll("\\", "/")}/consumer.js`] });
      assert.equal(active.results.find((candidate) => candidate.id === entry.id).action, "hold");
      assert.match(active.results.find((candidate) => candidate.id === entry.id).reason, /active/);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);

      let prepared = false;
      const released = await sweepArtifacts(root, {
        commands: [],
        beforeMove: async () => {
          prepared = true;
          assert.equal(nativeDeleteAccess(files.sealed), true);
          assert.notEqual((await stat(files.readonly)).mode & 0o200, 0);
        },
      });
      const moved = released.results.find((candidate) => candidate.id === entry.id);
      assert.equal(prepared, true);
      assert.equal(moved.action, "moved", JSON.stringify(moved));
      await rm(moved.destination, { recursive: true });
      await assert.rejects(access(moved.destination));
    }),
);

test(
  "dry-run preview leaves a later-released sealed tree untouched and prepares it before the real move",
  { skip: !windows },
  async () =>
    fixture(async ({ root, desktop }) => {
      const path = join(root, ".local/managed-artifacts/later-released");
      const entry = await beginArtifact({
        root,
        path,
        kind: "runtime-bundle",
        group: "later-released",
        lifecycle: authoredLifecycle("artifacts.test.mjs", "explicit-release"),
      });
      const files = await authoredFiles(path, "later");
      await finishArtifact(root, entry.id, "passed");
      const waiting = (await artifactStatus(root)).entries.find((candidate) => candidate.id === entry.id);
      assert.equal(waiting.state, "complete");
      assert.notEqual(waiting.disposition.decision, "ready-for-deletion");
      await retireArtifact(root, entry.id, "Authored later release; no consumer remains");
      const ready = (await artifactStatus(root)).entries.find((candidate) => candidate.id === entry.id);
      assert.equal(ready.disposition.decision, "ready-for-deletion");
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);
      const before = await authoredSnapshot([files.sealed, files.readonly]);
      const index = join(root, ".local/artifacts/index.json");
      const indexBefore = await readFile(index, "utf8");

      const preview = await sweepArtifacts(root, { dryRun: true, commands: [] });
      assert.equal(preview.results.find((candidate) => candidate.id === entry.id).action, "would-move");
      assert.equal(await readFile(index, "utf8"), indexBefore);
      assert.equal(nativeDeleteAccess(files.sealed), false);
      assert.equal((await stat(files.readonly)).mode & 0o200, 0);
      assert.deepEqual(await authoredSnapshot([files.sealed, files.readonly]), before);
      assert.equal((await readdir(join(desktop, "Project Trash"))).length, 0);

      let prepared = false;
      const result = await sweepArtifacts(root, {
        commands: [],
        beforeMove: async () => {
          prepared = true;
          assert.equal(nativeDeleteAccess(files.sealed), true);
          assert.notEqual((await stat(files.readonly)).mode & 0o200, 0);
          assert.deepEqual(await authoredSnapshot([files.sealed, files.readonly]), before);
        },
      });
      const moved = result.results.find((candidate) => candidate.id === entry.id);
      assert.equal(prepared, true);
      assert.equal(moved.action, "moved", JSON.stringify(moved));
      const receipt = JSON.parse(await readFile(join(result.batch, "manifest.json"), "utf8")).entries.find(
        (candidate) => candidate.id === entry.id,
      );
      assert.equal(receipt.decision, "SAFE TO DELETE");
      await rm(moved.destination, { recursive: true });
      await assert.rejects(access(moved.destination));
    }),
);

test("an enrolled legacy output is prepared at sweep before its first SAFE move", { skip: !windows }, async () =>
  fixture(async ({ root }) => {
    const path = join(root, ".local/managed-artifacts/legacy-deletable");
    const files = await authoredFiles(path, "legacy");
    await writeFile(join(path, "runtime-proof.json"), `${JSON.stringify({ format: "archive-runtime-proof-v1" })}\n`);
    const entry = await enrollReviewedArtifact({
      root,
      path,
      kind: "runtime-proof",
      group: "legacy-deletable",
      reason: "Authored legacy output with disposable bytes",
      lifecycle: authoredLifecycle("artifacts.test.mjs"),
    });
    assert.equal(entry.state, "complete");
    assert.equal(nativeDeleteAccess(files.sealed), false);
    const before = await authoredSnapshot([files.sealed, files.readonly]);
    let prepared = false;
    const result = await sweepArtifacts(root, {
      commands: [],
      beforeMove: async () => {
        prepared = true;
        assert.equal(nativeDeleteAccess(files.sealed), true);
        assert.deepEqual(await authoredSnapshot([files.sealed, files.readonly]), before);
      },
    });
    const moved = result.results.find((candidate) => candidate.id === entry.id);
    assert.equal(prepared, true);
    assert.equal(moved.action, "moved", JSON.stringify(moved));
    const receipt = JSON.parse(await readFile(join(result.batch, "manifest.json"), "utf8")).entries.find(
      (candidate) => candidate.id === entry.id,
    );
    assert.equal(receipt.decision, "SAFE TO DELETE");
    await rm(moved.destination, { recursive: true });
    await assert.rejects(access(moved.destination));
  }),
);
