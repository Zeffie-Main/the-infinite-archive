import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  checkNoticeInventory,
  describeInstaller,
  productionForbiddenNames,
  runtimeNodeFile,
  runtimeNoticePins,
  verifyRuntimeBundle,
} from "./runtime-bundle-integrity.mjs";

const paths = [
  runtimeNodeFile(),
  "apps/api/scripts/catalog-production-server.js",
  "apps/api/scripts/runtime-proof-server.js",
  "scripts/runtime-shell-proof.cjs",
  "scripts/runtime-shell-result.mjs",
  "scripts/run-runtime-shell-proof.mjs",
  "scripts/runtime-bundle-integrity.mjs",
  "scripts/runtime-job.ps1",
  "scripts/runtime-job.cs",
  "apps/api/src/index.js",
  "apps/api/src/maintenance-worker.js",
  "packages/data/scripts/catalog-production-application.js",
  "scripts/application-selection.mjs",
  "packages/data/drizzle/meta/_journal.json",
  "packages/data/scripts/catalog-production-bootstrap.ts",
  "packages/data/scripts/catalog-production-candidate.ts",
  "packages/data/scripts/catalog-production-candidate-replay.ts",
  "packages/data/scripts/catalog-production-candidate-schema.ts",
  "packages/data/scripts/catalog-production-conversion.ts",
  "packages/data/scripts/catalog-conversion-safety.ts",
  "packages/data/scripts/catalog-migration-audit.ts",
  "packages/data/scripts/catalog-migration-split-converter.ts",
  "pnpm-lock.yaml",
  "data/rules-profiles/commander-2026-09-25-v2.json",
  "data/rules-profiles/modern-2026-09-25-v1.json",
  "data/precons/precons.json",
];
async function fixture(work, platform = process.platform) {
  const root = await mkdtemp(join(tmpdir(), "archive-runtime-inventory-"));
  try {
    const files = [];
    for (const path of [runtimeNodeFile(platform), ...paths.slice(1)]) {
      const bytes = Buffer.from(`authored:${path}`);
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), bytes, { mode: 0o755 });
      files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    const manifest = {
      format: "archive-runtime-proof-v1",
      node: process.version,
      abi: process.versions.modules,
      platform,
      arch: process.arch,
      entry: paths[1],
      excludesPrivateData: true,
      installer: false,
      files,
      totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    };
    const save = () => writeFile(join(root, "runtime-proof.json"), JSON.stringify(manifest));
    await save();
    await work(root, manifest, save);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("runtime node file name follows the platform", () => {
  assert.equal(runtimeNodeFile("win32"), "runtime/node.exe");
  assert.equal(runtimeNodeFile("linux"), "runtime/node");
  assert.equal(runtimeNodeFile("darwin"), "runtime/node");
});
test("complete authored packaging bytes verify without granting authenticity or held authority", () =>
  fixture(async (root) => {
    const result = await verifyRuntimeBundle(root);
    assert.equal(result.files, paths.length);
    assert.equal(result.authenticity, false);
    assert.equal(result.heldLease, false);
    assert.match(result.manifestSha256, /^[a-f0-9]{64}$/u);
  }));
test("same-size corruption, missing and unexpected executable inputs refuse", async () => {
  for (const mode of ["corrupt", "missing", "extra"])
    await fixture(async (root) => {
      if (mode === "extra") await writeFile(join(root, "unlisted.cjs"), "untrusted");
      else if (mode === "missing") await unlink(join(root, paths[0]));
      else {
        const bytes = await readFile(join(root, paths[0]));
        bytes[0] ^= 1;
        await writeFile(join(root, paths[0]), bytes);
      }
      await assert.rejects(verifyRuntimeBundle(root));
    });
});
test("non-portable paths, case aliases and malformed byte records refuse", async () => {
  for (const path of [
    "../escape",
    "/absolute",
    "C:/drive",
    "scripts\\alias",
    "scripts/a:stream",
    "scripts/con.js",
    "scripts/trailing.",
    "scripts/space ",
    "scripts//empty",
    "runtime-proof.json",
    "SCRIPTS/runtime-job.cs",
  ])
    await fixture(async (root, manifest, save) => {
      manifest.files.push({ ...manifest.files[0], path });
      manifest.totalBytes += manifest.files[0].size;
      await save();
      await assert.rejects(verifyRuntimeBundle(root));
    });
  for (const change of [{ size: -1 }, { size: 1.5 }, { sha256: "no hash" }])
    await fixture(async (root, manifest, save) => {
      Object.assign(manifest.files[0], change);
      await save();
      await assert.rejects(verifyRuntimeBundle(root));
    });
});
test("wrong runtime, metadata, required asset, total and manifest bytes refuse", async () => {
  for (const key of [
    "format",
    "node",
    "abi",
    "platform",
    "arch",
    "entry",
    "excludesPrivateData",
    "installer",
    "totalBytes",
  ])
    await fixture(async (root, manifest, save) => {
      manifest[key] = "invalid";
      await save();
      await assert.rejects(verifyRuntimeBundle(root));
    });
  await fixture(async (root, manifest, save) => {
    manifest.files.shift();
    manifest.totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    await save();
    await assert.rejects(verifyRuntimeBundle(root));
  });
  await fixture(async (root) => {
    await writeFile(join(root, "runtime-proof.json"), "{partial");
    await assert.rejects(verifyRuntimeBundle(root));
  });
});
test("a bundle made for another platform or architecture says so", async () => {
  const otherPlatform = process.platform === "win32" ? "linux" : "win32";
  await fixture(async (root, manifest, save) => {
    manifest.platform = otherPlatform;
    await save();
    await assert.rejects(
      verifyRuntimeBundle(root),
      new RegExp(
        `This bundle was made for ${otherPlatform} ${process.arch}, not ${process.platform} ${process.arch}`,
        "u",
      ),
    );
  });
  const otherArch = process.arch === "arm64" ? "x64" : "arm64";
  await fixture(async (root, manifest, save) => {
    manifest.arch = otherArch;
    await save();
    await assert.rejects(
      verifyRuntimeBundle(root),
      new RegExp(
        `This bundle was made for ${process.platform} ${otherArch}, not ${process.platform} ${process.arch}`,
        "u",
      ),
    );
  });
});
test("a manifest without platform or arch refuses", async () => {
  for (const key of ["platform", "arch"])
    await fixture(async (root, manifest, save) => {
      delete manifest[key];
      await save();
      await assert.rejects(verifyRuntimeBundle(root), /missing platform or arch/u);
    });
});
test("a non-Windows bundle refuses runtime/node without an executable bit", () =>
  fixture(async (root) => {
    const node = join(root, runtimeNodeFile("linux"));
    if (process.platform !== "win32") await chmod(node, 0o644);
    await assert.rejects(verifyRuntimeBundle(root, "linux"), /not executable/u);
    if (process.platform !== "win32") {
      await chmod(node, 0o755);
      await verifyRuntimeBundle(root, "linux");
    }
  }, "linux"));
test("a bundle without the first-run entry, builder or selection module refuses", async () => {
  for (const path of paths.slice(9))
    await fixture(async (root, manifest, save) => {
      manifest.files = manifest.files.filter((file) => file.path !== path);
      manifest.totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
      await unlink(join(root, path));
      await save();
      await assert.rejects(verifyRuntimeBundle(root), /Missing required proof asset/u);
    });
});
test("hard-linked executable bytes refuse even when their hash matches", () =>
  fixture(async (root) => {
    await link(join(root, paths[0]), join(root, "linked.exe"));
    await assert.rejects(verifyRuntimeBundle(root), /single-link/u);
  }));
test("directory links refuse before traversing another runtime surface", () =>
  fixture(async (root) => {
    const alias = join(root, "scripts-alias");
    await symlink(join(root, "scripts"), alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(verifyRuntimeBundle(root), /links are unsupported/u);
    await assert.rejects(verifyRuntimeBundle(alias), /ordinary directory/u);
  }));

const proofPaths = new Set([
  "apps/api/scripts/runtime-proof-server.js",
  "scripts/runtime-shell-proof.cjs",
  "scripts/runtime-shell-result.mjs",
  "scripts/run-runtime-shell-proof.mjs",
  "scripts/runtime-job.ps1",
  "scripts/runtime-job.cs",
]);
async function productionFixture(work) {
  await fixture(async (root, manifest, save) => {
    manifest.profile = "production";
    manifest.files = manifest.files.filter((file) => !proofPaths.has(file.path));
    for (const path of proofPaths) await unlink(join(root, path));
    const bytes = Buffer.from("{}");
    await writeFile(join(root, "runtime/third-party-inventory.json"), bytes);
    manifest.files.push({
      path: "runtime/third-party-inventory.json",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    manifest.totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    await save();
    await work(root, manifest, save);
  });
}
test("a production bundle verifies without proof-only files and refuses a missing notice inventory", () =>
  productionFixture(async (root, manifest, save) => {
    assert.equal((await verifyRuntimeBundle(root)).files, manifest.files.length);
    manifest.files = manifest.files.filter((file) => file.path !== "runtime/third-party-inventory.json");
    manifest.totalBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    await unlink(join(root, "runtime/third-party-inventory.json"));
    await save();
    await assert.rejects(verifyRuntimeBundle(root), /notice inventory/u);
  }));
test("a production bundle refuses every named acceptance, fixture or proof entry", async () => {
  for (const name of productionForbiddenNames)
    await productionFixture(async (root, manifest, save) => {
      const path = `apps/api/scripts/${/\.\w+$/u.test(name) ? name : `${name}.js`}`,
        bytes = Buffer.from("authored");
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), bytes);
      manifest.files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      manifest.totalBytes += bytes.length;
      await save();
      await assert.rejects(verifyRuntimeBundle(root), /production bundle/u, name);
    });
});

const fingerprintSources = ["catalog-production-bootstrap.ts", "catalog-production-candidate.ts"];
async function fingerprintedScripts() {
  const scripts = new Set();
  for (const source of fingerprintSources) {
    const text = await readFile(new URL(`../packages/data/scripts/${source}`, import.meta.url), "utf8");
    // The list whose entries are hashed by file URL next to the script is the runtime fingerprint.
    for (const block of text.matchAll(
      /for \(const name of \[([^\]]*)\]\)[\s\S]{0,200}?sha256File\(fileURLToPath\(new URL\(name, import\.meta\.url\)\)\)/gu,
    ))
      for (const name of block[1].matchAll(/"([^"]+\.ts)"/gu)) scripts.add(name[1]);
  }
  return [...scripts];
}

test("every fingerprinted catalog script source is a required bundle asset", async () => {
  const integrity = await readFile(new URL("./runtime-bundle-integrity.mjs", import.meta.url), "utf8"),
    block = /const required = \[([\s\S]*?)\];/u.exec(integrity);
  assert(block, "runtime-bundle-integrity.mjs has no required list");
  const required = new Set([...block[1].matchAll(/"([^"]+)"/gu)].map((match) => match[1]));
  const scripts = await fingerprintedScripts();
  assert(scripts.length > 0, "no fingerprinted catalog scripts parsed");
  for (const name of scripts)
    assert(required.has(`packages/data/scripts/${name}`), `${name} is fingerprinted but not a required bundle asset`);
});

test("an installer reports its exact bytes and an empty or linked file refuses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "archive-installer-"));
  try {
    const path = join(directory, "setup.exe"),
      bytes = Buffer.from("authored installer");
    await writeFile(path, bytes);
    const report = await describeInstaller(path);
    assert.equal(report.size, bytes.length);
    assert.equal(report.sha256, createHash("sha256").update(bytes).digest("hex"));
    await writeFile(join(directory, "empty.exe"), "");
    await assert.rejects(describeInstaller(join(directory, "empty.exe")), /non-empty/u);
    await link(path, join(directory, "linked.exe"));
    await assert.rejects(describeInstaller(join(directory, "linked.exe")), /single-link/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const entry = (over = {}) => ({
  name: "zod",
  version: "4.0.0",
  path: "node_modules/zod",
  declaredLicense: "MIT",
  rootNoticeFiles: [{ file: "LICENSE", sha256: "a".repeat(64) }],
  ...over,
});
const pins = { "zod@4.0.0": { license: "MIT", notices: { LICENSE: "a".repeat(64) } } };
test("notice inventory accepts a matching package and pins every shipped one with a licence", () => {
  checkNoticeInventory([entry()], pins);
  for (const [id, pin] of Object.entries(runtimeNoticePins)) assert(pin.license, `${id} has no pinned licence`);
});
test("staging refuses a package with no licence, an unlisted package and changed notice bytes", () => {
  assert.throws(() => checkNoticeInventory([entry({ declaredLicense: null })], pins), /no licence/u);
  assert.throws(() => checkNoticeInventory([entry({ name: "extra" })], pins), /not in the pinned notice inventory/u);
  assert.throws(
    () => checkNoticeInventory([entry({ rootNoticeFiles: [{ file: "LICENSE", sha256: "b".repeat(64) }] })], pins),
    /Notice bytes changed/u,
  );
});
