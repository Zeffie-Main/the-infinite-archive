import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  buildDockerRunArgs,
  checkLinuxInstalled,
  defaultOutputDirectory,
  parseArgs,
  parseContainerResult,
  repositoryContainerPath,
  verifyChecksum,
} from "./linux-installed-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");
const caseNames = [
  "first-start",
  "smoke",
  "deck-kept-1",
  "card-update",
  "clean-stop",
  "second-start",
  "second-copy",
  "sidecar-killed",
  "read-only-folder",
];

function makeCases(failed = new Set()) {
  return caseNames.map((name, index) => ({
    name,
    status: failed.has(name) ? "FAIL" : "PASS",
    ok: !failed.has(name),
    seconds: index + 0.5,
    detail: failed.has(name) ? `${name} failed on purpose` : `${name} ok`,
    values: { index },
  }));
}

function containerResult(failed = new Set(), appVersion = "0.2.0") {
  return {
    format: "mtg-tool-linux-installed-check-container-v1",
    appImage: "The-Infinite-Archive-0.2.0-linux-x64.AppImage",
    appVersion,
    cases: makeCases(failed),
  };
}

function makeFixture({ checksum = true, bytes = Buffer.from("authored AppImage") } = {}) {
  const base = mkdtempSync(join(tmpdir(), "archive-linux-check-test-"));
  const repositoryRoot = join(base, "repo");
  mkdirSync(repositoryRoot, { recursive: true });
  const appImage = join(base, "The-Infinite-Archive-0.2.0-linux-x64.AppImage");
  writeFileSync(appImage, bytes);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (checksum) writeFileSync(`${appImage}.sha256`, `${digest}  The-Infinite-Archive-0.2.0-linux-x64.AppImage\n`);
  const output = join(base, "out");
  return { base, repositoryRoot, appImage, digest, output };
}

function outMountHost(args) {
  const index = args.indexOf("-v");
  for (let position = 0; position < args.length; position++) {
    if (args[position] !== "-v") continue;
    const spec = args[position + 1];
    if (!spec.endsWith(":/out")) continue;
    return spec.slice(0, -":/out".length);
  }
  throw new Error("No /out mount in docker run arguments");
}

function fakeDocker({
  container = containerResult(),
  runExit = 0,
  writeResult = true,
  png = false,
  throwOnRun = false,
} = {}) {
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    if (command !== "docker") throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    if (args[0] === "info") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "volume" && args[1] === "create") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "volume" && args[1] === "rm") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "run") {
      if (throwOnRun) throw new Error("docker run failed to start");
      if (writeResult) {
        const host = outMountHost(args);
        writeFileSync(join(host, "linux-result.json"), JSON.stringify(container));
        if (png) writeFileSync(join(host, "readonly-folder.png"), "authored png");
      }
      return { code: runExit, stdout: "", stderr: runExit ? "cases failed" : "" };
    }
    throw new Error(`Unexpected docker arguments: ${args.join(" ")}`);
  };
  return { calls, run };
}

test("parseArgs accepts appimage and optional output in any order and refuses bad arguments", () => {
  assert.deepEqual(parseArgs(["--appimage", "app.AppImage"]), { appimage: "app.AppImage", output: undefined });
  assert.deepEqual(parseArgs(["--output", "results", "--appimage", "app.AppImage"]), {
    appimage: "app.AppImage",
    output: "results",
  });
  for (const argv of [
    [],
    ["--unknown"],
    ["--appimage"],
    ["--appimage", "--output", "out"],
    ["--appimage", "a", "--appimage", "b"],
    ["--output", "out"],
    ["x"],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      /Usage: pnpm desktop:linux:check --appimage <file> \[--output <folder>\]/u,
      JSON.stringify(argv),
    );
  }
});

test("default output is .local/smoke under the repository", () => {
  assert.equal(defaultOutputDirectory(repo), join(repo, ".local", "smoke"));
  assert.equal(defaultOutputDirectory("C:\\repo"), join("C:\\repo", ".local", "smoke"));
});

test("repositoryContainerPath mirrors a Windows path under /mnt/host", () => {
  assert.equal(repositoryContainerPath("C:\\Users\\player\\checkout", "win32"), "/mnt/host/c/Users/player/checkout");
  assert.equal(repositoryContainerPath("/home/player/checkout", "linux"), "/repo");
});

test("a missing AppImage is refused before Docker starts", async () => {
  const fixture = makeFixture();
  const fake = fakeDocker();
  try {
    await assert.rejects(
      () =>
        checkLinuxInstalled({
          argv: ["--appimage", join(fixture.base, "missing.AppImage"), "--output", fixture.output],
          repositoryRoot: fixture.repositoryRoot,
          run: fake.run,
          log: () => {},
        }),
      /AppImage not found/u,
    );
    assert.equal(fake.calls.length, 0);
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a wrong or malformed checksum is refused before Docker starts", async () => {
  for (const content of [`${"0".repeat(64)}  The-Infinite-Archive-0.2.0-linux-x64.AppImage\n`, "not a checksum\n"]) {
    const fixture = makeFixture({ checksum: false });
    writeFileSync(`${fixture.appImage}.sha256`, content);
    const fake = fakeDocker();
    try {
      await assert.rejects(
        () =>
          checkLinuxInstalled({
            argv: ["--appimage", fixture.appImage, "--output", fixture.output],
            repositoryRoot: fixture.repositoryRoot,
            run: fake.run,
            log: () => {},
          }),
        /Checksum mismatch|Invalid checksum file/u,
      );
      assert.equal(fake.calls.length, 0);
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  }
});

test("a missing checksum file is allowed and a matching one is recorded", async () => {
  const fixture = makeFixture();
  assert.deepEqual(await verifyChecksum(fixture.appImage, fixture.digest), {
    file: `${fixture.appImage}.sha256`,
    verified: true,
    expected: fixture.digest,
  });
  rmSync(`${fixture.appImage}.sha256`);
  assert.deepEqual(await verifyChecksum(fixture.appImage, fixture.digest), { file: null, verified: false });
  rmSync(fixture.base, { recursive: true, force: true });
});

test("docker run receives the exact arguments with a read-only AppImage, fresh volume and no privileged mode or port", () => {
  const fixture = makeFixture();
  try {
    const args = buildDockerRunArgs({
      appImage: fixture.appImage,
      repositoryRoot: fixture.repositoryRoot,
      volumeName: "check-volume",
      containerName: "check-container",
      tempOutput: fixture.output,
    });
    const containerRepo = repositoryContainerPath(fixture.repositoryRoot);
    assert.deepEqual(args, [
      "run",
      "--rm",
      "--name",
      "check-container",
      "--user",
      "checker",
      "-v",
      `${fixture.appImage.replaceAll("\\", "/")}:/app/The-Infinite-Archive.AppImage:ro`,
      "-v",
      "check-volume:/data",
      "-v",
      `${fixture.repositoryRoot.replaceAll("\\", "/")}:${containerRepo}`,
      "-v",
      `${fixture.output.replaceAll("\\", "/")}:/out`,
      "-e",
      `MTG_REPO_DIR=${containerRepo}`,
      "mtg-tool-linux-build",
      "node",
      "/usr/local/bin/linux-installed-check.mjs",
    ]);
    assert.ok(!args.includes("--privileged"));
    assert.ok(!args.includes("-p") && !args.includes("--publish") && !args.includes("--publish-all"));
    assert.ok(args.includes(`${fixture.appImage.replaceAll("\\", "/")}:/app/The-Infinite-Archive.AppImage:ro`));
    assert.ok(!args.some((arg) => /^0\.0\.0\.0:|^127\.0\.0\.1:|\d+:\d+\/tcp$/u.test(arg)), "no published port");
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("success prints one line per case, writes the JSON result and removes the volume", async () => {
  const fixture = makeFixture();
  const fake = fakeDocker({ png: true });
  const logs = [];
  try {
    const result = await checkLinuxInstalled({
      argv: ["--appimage", fixture.appImage, "--output", fixture.output],
      repositoryRoot: fixture.repositoryRoot,
      run: fake.run,
      log: (line) => logs.push(line),
      volumeName: "success-volume",
      containerName: "success-container",
    });
    assert.equal(result.ok, true);
    assert.equal(result.appImage, "The-Infinite-Archive-0.2.0-linux-x64.AppImage");
    assert.equal(result.sha256, fixture.digest);
    assert.equal(result.appVersion, "0.2.0");
    assert.equal(result.cases.length, 9);
    assert.deepEqual(result.screenshots, ["readonly-folder.png"]);
    assert.ok(existsSync(join(fixture.output, "linux-latest.json")));
    assert.ok(existsSync(join(fixture.output, "readonly-folder.png")));
    const saved = JSON.parse(readFileSync(join(fixture.output, "linux-latest.json"), "utf8"));
    assert.equal(saved.sha256, fixture.digest);
    assert.equal(saved.cases.length, 9);
    assert.equal(logs.length, 9);
    assert.match(logs[0], /^PASS first-start \(0\.5s\) first-start ok$/u);
    assert.ok(
      fake.calls.some(
        (call) => call.args[0] === "volume" && call.args[1] === "rm" && call.args[3] === "success-volume",
      ),
    );
    const runArgs = fake.calls.find((call) => call.command === "docker" && call.args[0] === "run").args;
    assert.ok(runArgs.includes("success-volume:/data"));
    assert.ok(runArgs.includes("--name"));
    assert.ok(runArgs.includes("--user"));
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("one FAIL keeps the other cases, prints all lines and marks the result failed (non-zero exit)", async () => {
  const fixture = makeFixture();
  const fake = fakeDocker({ container: containerResult(new Set(["smoke"])), runExit: 1 });
  const logs = [];
  try {
    const result = await checkLinuxInstalled({
      argv: ["--appimage", fixture.appImage, "--output", fixture.output],
      repositoryRoot: fixture.repositoryRoot,
      run: fake.run,
      log: (line) => logs.push(line),
      volumeName: "fail-case-volume",
      containerName: "fail-case-container",
    });
    assert.equal(result.ok, false);
    assert.equal(result.cases.length, 9);
    assert.equal(result.cases.find((entry) => entry.name === "smoke").ok, false);
    assert.equal(result.cases.filter((entry) => entry.ok).length, 8);
    assert.equal(logs.length, 9);
    assert.ok(logs.some((line) => line.startsWith("FAIL smoke (1.5s) smoke failed on purpose")));
    assert.ok(logs.some((line) => line.startsWith("PASS read-only-folder (8.5s)")));
    const saved = JSON.parse(readFileSync(join(fixture.output, "linux-latest.json"), "utf8"));
    assert.equal(saved.ok, false);
    assert.equal(saved.cases.length, 9);
    assert.ok(
      fake.calls.some(
        (call) => call.args[0] === "volume" && call.args[1] === "rm" && call.args[3] === "fail-case-volume",
      ),
    );
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test("a failed container run removes the volume and still reports no result", async () => {
  for (const behavior of [
    { writeResult: false, runExit: 7 },
    { writeResult: false, throwOnRun: true },
  ]) {
    const fixture = makeFixture();
    const fake = fakeDocker(behavior);
    const logs = [];
    try {
      await assert.rejects(
        () =>
          checkLinuxInstalled({
            argv: ["--appimage", fixture.appImage, "--output", fixture.output],
            repositoryRoot: fixture.repositoryRoot,
            run: fake.run,
            log: (line) => logs.push(line),
            volumeName: "failed-volume",
            containerName: "failed-container",
          }),
        behavior.throwOnRun
          ? /docker run failed to start|Linux check container failed/u
          : /Linux check container failed \(exit 7\)/u,
      );
      assert.equal(logs.length, 0);
      const removed = fake.calls.find((call) => call.args[0] === "volume" && call.args[1] === "rm");
      assert.ok(removed, "docker volume rm must run after a failed container");
      assert.deepEqual(removed.args, ["volume", "rm", "-f", "failed-volume"]);
      assert.ok(!existsSync(join(fixture.output, "linux-latest.json")));
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  }
});

test("invalid container result JSON is rejected", () => {
  assert.throws(() => parseContainerResult("not json"), /Invalid Linux check result JSON/u);
  assert.throws(() => parseContainerResult(JSON.stringify({ cases: [] })), /carries no cases/u);
  const parsed = parseContainerResult(JSON.stringify(containerResult(new Set(["clean-stop"]))));
  assert.equal(parsed.cases.find((entry) => entry.name === "clean-stop").status, "FAIL");
  assert.equal(parsed.cases.length, 9);
});
