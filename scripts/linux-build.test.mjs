import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { buildLinux, defaultOutputDirectory, parseArgs } from "./linux-build.mjs";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const APPIMAGE = (version) => `The-Infinite-Archive-${version}-linux-x64.AppImage`;

function pathToDocker(path) {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function writeCatalog(directory, schemaVersion) {
  mkdirSync(directory, { recursive: true });
  const files = {};
  for (const [key, file] of [
    ["catalog", "legacy-catalog.sqlite.gz"],
    ["user", "user.sqlite.gz"],
  ]) {
    const bytes = Buffer.from(key);
    writeFileSync(join(directory, file), bytes);
    files[key] = { compressedSize: bytes.length };
  }
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({ format: "mtg-tool-bundled-catalog-v1", catalogSchemaVersion: schemaVersion, files }),
  );
}

function makeFixture(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), "archive-linux-build-test-"));
  const root = join(base, "repo");
  mkdirSync(root, { recursive: true });
  const catalog = join(base, "catalog");
  const schema = overrides.schema ?? 29;
  writeCatalog(catalog, overrides.catalogSchema ?? schema);
  const output = join(base, "output");
  const commonDir = overrides.commonDir ?? join(base, "common", ".git");
  const version = overrides.version ?? "0.2.0";
  const packageManager = overrides.packageManager ?? "pnpm@11.19.0";
  const packageJson = JSON.stringify({ name: "mtg-tool", version, packageManager });
  const migrations = `export const CURRENT_SCHEMA_VERSION = ${schema};\n`;
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    const handled = await overrides.handler?.(command, args, options);
    if (handled !== undefined) return handled;
    if (command === "git") {
      if (args[0] === "rev-parse" && args[1] === "--verify") {
        if (overrides.unknownRef) return { code: 128, stdout: "", stderr: "unknown revision" };
        return { code: 0, stdout: `${COMMIT}\n`, stderr: "" };
      }
      if (args[0] === "status" && args[1] === "--porcelain") {
        return { code: 0, stdout: overrides.status ?? "", stderr: "" };
      }
      if (args[0] === "show" && args[1] === `${COMMIT}:package.json`) {
        return { code: 0, stdout: packageJson, stderr: "" };
      }
      if (args[0] === "show" && args[1] === `${COMMIT}:packages/data/src/migrations.ts`) {
        return { code: 0, stdout: migrations, stderr: "" };
      }
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
        return { code: 0, stdout: `${commonDir}\n`, stderr: "" };
      }
    }
    if (command === "docker" && args[0] === "info") {
      return overrides.dockerInfo ?? { code: 0, stdout: "", stderr: "" };
    }
    if (command === "docker" && args[0] === "build") {
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };
  return { base, root, catalog, output, commonDir, version, calls, run };
}

function writeToMount(args, target, name, contents) {
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-v") continue;
    const spec = args[index + 1];
    if (!spec.endsWith(`:${target}`)) continue;
    const host = spec.slice(0, -`:${target}`.length);
    writeFileSync(join(host, name), contents);
    return host;
  }
  throw new Error(`No mount for ${target}`);
}

test("parseArgs accepts ref, version and output in any order and refuses bad arguments", () => {
  assert.deepEqual(parseArgs([]), { ref: undefined, version: undefined, output: undefined });
  assert.deepEqual(parseArgs(["--output", "dist", "--version", "1.2.3", "--ref", "main"]), {
    ref: "main",
    version: "1.2.3",
    output: "dist",
  });
  for (const argv of [["--unknown"], ["--ref"], ["--ref", "--version", "1.2.3"], ["--ref", "a", "--ref", "b"], ["x"]]) {
    assert.throws(() => parseArgs(argv), /Usage: pnpm desktop:linux/u, JSON.stringify(argv));
  }
});

test("defaultOutputDirectory matches build-installer's output folder", () => {
  const fixture = makeFixture();
  try {
    assert.equal(defaultOutputDirectory(fixture.root, {}), resolve(dirname(fixture.root), "..", "o"));
    assert.equal(defaultOutputDirectory(fixture.root, { MTG_INSTALLER_OUTPUT_DIR: fixture.output }), fixture.output);
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a bad version is refused before Docker is called", async () => {
  const fixture = makeFixture();
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ argv: ["--version", "1.2"], repositoryRoot: fixture.root, env, run: fixture.run }),
      /x\.y\.z/u,
    );
    assert.ok(!fixture.calls.some((call) => call.command === "docker"));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("an unknown ref stops with the exact message", async () => {
  const fixture = makeFixture({ unknownRef: true });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ argv: ["--ref", "nope"], repositoryRoot: fixture.root, env, run: fixture.run }),
      /^Error: Unknown commit: nope$/u,
    );
    assert.ok(!fixture.calls.some((call) => call.command === "docker"));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a dirty working tree is refused without --ref and ignored when --ref is given", async () => {
  const fixture = makeFixture({
    status: " M scripts/linux-build.mjs\n",
    dockerInfo: { code: 1, stdout: "", stderr: "not running" },
  });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ repositoryRoot: fixture.root, env, run: fixture.run }),
      /^Error: Uncommitted changes would not be in the build\. Commit them or name a commit with --ref\.$/u,
    );
    fixture.calls.length = 0;
    await assert.rejects(
      () => buildLinux({ argv: ["--ref", "HEAD"], repositoryRoot: fixture.root, env, run: fixture.run }),
      /Docker Desktop is not running/u,
    );
    assert.ok(!fixture.calls.some((call) => call.command === "git" && call.args[0] === "status"));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("Docker missing stops with the exact message", async () => {
  const fixture = makeFixture({
    handler: (command, args) => {
      if (command === "docker" && args[0] === "info") {
        throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
      }
      return undefined;
    },
  });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ repositoryRoot: fixture.root, env, run: fixture.run }),
      /^Error: Docker Desktop is needed to build the Linux version\.$/u,
    );
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("Docker stopped stops with the exact message", async () => {
  const fixture = makeFixture({ dockerInfo: { code: 1, stdout: "", stderr: "pipe not found" } });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ repositoryRoot: fixture.root, env, run: fixture.run }),
      /^Error: Docker Desktop is not running\. Start it, then run this again\.$/u,
    );
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("the catalog is checked against the schema from the commit being built", async () => {
  const fixture = makeFixture({ schema: 30, catalogSchema: 29 });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await assert.rejects(
      () => buildLinux({ repositoryRoot: fixture.root, env, run: fixture.run }),
      /this build needs 30/u,
    );
    assert.ok(!fixture.calls.some((call) => call.command === "docker"));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("docker build and run receive the exact arguments with read-only mounts and no --privileged", async () => {
  const bytes = Buffer.from("authored AppImage");
  const fixture = makeFixture({
    packageManager: "pnpm@11.19.0",
    handler: (command, args) => {
      if (command === "docker" && args[0] === "run") {
        writeToMount(args, "/out", APPIMAGE("0.2.0"), bytes);
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    },
  });
  const env = { MTG_BUNDLED_CATALOG: fixture.catalog };
  try {
    await buildLinux({
      argv: ["--output", fixture.output],
      repositoryRoot: fixture.root,
      env,
      run: fixture.run,
      log: () => {},
    });
    const docker = fixture.calls.filter((call) => call.command === "docker").map((call) => call.args);
    assert.deepEqual(docker[0], ["info"]);
    assert.deepEqual(docker[1], [
      "build",
      "--tag",
      "mtg-tool-linux-build",
      "--build-arg",
      "PNPM_VERSION=11.19.0",
      join(fixture.root, "scripts", "linux-build"),
    ]);
    const runArgs = docker[2];
    assert.equal(runArgs.length, 17);
    const outMount = runArgs[9];
    assert.ok(outMount.endsWith(":/out"));
    const tempOutput = outMount.slice(0, -":/out".length);
    assert.deepEqual(runArgs, [
      "run",
      "--rm",
      "-v",
      `${pathToDocker(fixture.commonDir)}:/src:ro`,
      "-v",
      `${pathToDocker(fixture.catalog)}:/catalog:ro`,
      "-v",
      "mtg-tool-linux-build:/work",
      "-v",
      `${pathToDocker(tempOutput)}:/out`,
      "-e",
      "MTG_BUNDLED_CATALOG=/catalog",
      "mtg-tool-linux-build",
      "bash",
      "/usr/local/bin/linux-build.sh",
      COMMIT,
      "0.2.0",
    ]);
    assert.ok(!runArgs.some((arg) => arg.includes("--privileged")));
    assert.ok(runArgs.includes(`${pathToDocker(fixture.commonDir)}:/src:ro`));
    assert.ok(runArgs.includes(`${pathToDocker(fixture.catalog)}:/catalog:ro`));
    assert.ok(!existsSync(tempOutput));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a worktree's common git folder is mounted read-only, not the worktree git directory", async () => {
  const base = mkdtempSync(join(tmpdir(), "archive-linux-build-common-"));
  const sharedCommon = join(base, "main-checkout", ".git");
  const fixture = makeFixture({
    commonDir: sharedCommon,
    handler: (command, args) => {
      if (command === "docker" && args[0] === "run") {
        writeToMount(args, "/out", APPIMAGE("0.2.0"), Buffer.from("AppImage"));
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    },
  });
  try {
    await buildLinux({
      argv: ["--output", fixture.output],
      repositoryRoot: fixture.root,
      env: { MTG_BUNDLED_CATALOG: fixture.catalog },
      run: fixture.run,
      log: () => {},
    });
    const runArgs = fixture.calls.find((call) => call.command === "docker" && call.args[0] === "run").args;
    const mounts = runArgs.filter((arg, index) => runArgs[index - 1] === "-v");
    assert.ok(mounts.includes(`${pathToDocker(sharedCommon)}:/src:ro`));
    assert.ok(!mounts.includes(`${pathToDocker(join(fixture.root, ".git"))}:/src:ro`));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test("a failed container leaves the output folder as it was and removes the temporary folder", async () => {
  const fixture = makeFixture({
    handler: (command, args) => {
      if (command === "docker" && args[0] === "run") {
        writeToMount(args, "/out", APPIMAGE("0.2.0"), Buffer.from("partial AppImage"));
        return { code: 7, stdout: "", stderr: "build failed" };
      }
      return undefined;
    },
  });
  mkdirSync(fixture.output, { recursive: true });
  const oldFile = join(fixture.output, APPIMAGE("0.2.0"));
  const oldChecksum = oldFile + ".sha256";
  writeFileSync(oldFile, "old AppImage");
  writeFileSync(oldChecksum, "old checksum");
  const before = readdirSync(fixture.output).sort();
  try {
    await assert.rejects(
      () =>
        buildLinux({
          argv: ["--output", fixture.output],
          repositoryRoot: fixture.root,
          env: { MTG_BUNDLED_CATALOG: fixture.catalog },
          run: fixture.run,
          log: () => {},
        }),
      /Linux build container failed \(exit 7\)/u,
    );
    assert.deepEqual(readdirSync(fixture.output).sort(), before);
    assert.equal(readFileSync(oldFile, "utf8"), "old AppImage");
    assert.equal(readFileSync(oldChecksum, "utf8"), "old checksum");
    const runArgs = fixture.calls.find((call) => call.command === "docker" && call.args[0] === "run").args;
    const outMount = runArgs.find((arg) => arg.endsWith(":/out"));
    assert.ok(!existsSync(outMount.slice(0, -":/out".length)));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a missing or empty AppImage after a successful container leaves the output folder as it was", async () => {
  for (const contents of [undefined, Buffer.alloc(0)]) {
    const fixture = makeFixture({
      handler: (command, args) => {
        if (command === "docker" && args[0] === "run") {
          if (contents !== undefined) writeToMount(args, "/out", APPIMAGE("0.2.0"), contents);
          return { code: 0, stdout: "", stderr: "" };
        }
        return undefined;
      },
    });
    mkdirSync(fixture.output, { recursive: true });
    const oldFile = join(fixture.output, APPIMAGE("0.2.0"));
    writeFileSync(oldFile, "old AppImage");
    try {
      await assert.rejects(
        () =>
          buildLinux({
            argv: ["--output", fixture.output],
            repositoryRoot: fixture.root,
            env: { MTG_BUNDLED_CATALOG: fixture.catalog },
            run: fixture.run,
            log: () => {},
          }),
        /did not produce/u,
      );
      assert.deepEqual(readdirSync(fixture.output), [APPIMAGE("0.2.0")]);
      assert.equal(readFileSync(oldFile, "utf8"), "old AppImage");
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  }
});

test("success moves the AppImage, writes the release-format checksum and prints the result", async () => {
  const bytes = Buffer.from("authored AppImage bytes");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const fixture = makeFixture({
    handler: (command, args) => {
      if (command === "docker" && args[0] === "run") {
        writeToMount(args, "/out", APPIMAGE("0.2.0"), bytes);
        return { code: 0, stdout: "", stderr: "" };
      }
      return undefined;
    },
  });
  mkdirSync(fixture.output, { recursive: true });
  const oldFile = join(fixture.output, APPIMAGE("0.2.0"));
  writeFileSync(oldFile, "old AppImage");
  writeFileSync(oldFile + ".sha256", "old checksum");
  const logs = [];
  try {
    const result = await buildLinux({
      argv: ["--output", fixture.output],
      repositoryRoot: fixture.root,
      env: { MTG_BUNDLED_CATALOG: fixture.catalog },
      run: fixture.run,
      log: (line) => logs.push(line),
      now: (() => {
        let time = 1_000;
        return () => (time += 500);
      })(),
    });
    const finalFile = join(fixture.output, APPIMAGE("0.2.0"));
    assert.equal(result.path, finalFile);
    assert.equal(result.size, bytes.length);
    assert.equal(result.sha256, digest);
    assert.equal(result.durationMs, 500);
    assert.deepEqual(readFileSync(finalFile), bytes);
    assert.equal(readFileSync(finalFile + ".sha256", "utf8"), `${digest}  ${APPIMAGE("0.2.0")}\n`);
    assert.deepEqual(readdirSync(fixture.output).sort(), [APPIMAGE("0.2.0"), `${APPIMAGE("0.2.0")}.sha256`].sort());
    assert.equal(logs.length, 4);
    assert.match(logs[0], /Linux AppImage: /u);
    assert.match(logs[1], new RegExp(`^Size: ${bytes.length} bytes$`, "u"));
    assert.match(logs[2], new RegExp(`^SHA-256: ${digest}$`, "u"));
    assert.match(logs[3], /^Duration: 0\.5s$/u);
    const runArgs = fixture.calls.find((call) => call.command === "docker" && call.args[0] === "run").args;
    const outMount = runArgs.find((arg) => arg.endsWith(":/out"));
    assert.ok(!existsSync(outMount.slice(0, -":/out".length)));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});
