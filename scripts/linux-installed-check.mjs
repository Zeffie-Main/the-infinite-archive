import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerMount, image, runProcess } from "./linux-build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const usage = "Usage: pnpm desktop:linux:check --appimage <file> [--output <folder>]";
const resultName = "linux-latest.json";
const containerPaths = {
  appImage: "/app/The-Infinite-Archive.AppImage",
  data: "/data",
  output: "/out",
};

export function parseArgs(argv) {
  const options = { appimage: undefined, output: undefined };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (!["--appimage", "--output"].includes(flag)) assert.fail(usage);
    const value = argv[++index];
    assert(value !== undefined && value !== "" && !value.startsWith("-"), usage);
    const key = flag.slice(2);
    assert(options[key] === undefined, usage);
    options[key] = value;
  }
  assert(options.appimage !== undefined, usage);
  return options;
}

export function defaultOutputDirectory(repositoryRoot = root) {
  return join(repositoryRoot, ".local", "smoke");
}

export function repositoryContainerPath(repositoryRoot, platform = process.platform) {
  if (platform !== "win32") return "/repo";
  const normalized = repositoryRoot.replaceAll("\\", "/");
  return `/mnt/host/${normalized[0].toLowerCase()}${normalized.slice(2)}`;
}

export function buildDockerRunArgs({
  appImage,
  repositoryRoot,
  containerRepository = repositoryContainerPath(repositoryRoot),
  volumeName,
  containerName,
  tempOutput,
}) {
  return [
    "run",
    "--rm",
    "--name",
    containerName,
    "--user",
    "checker",
    "-v",
    dockerMount(appImage, containerPaths.appImage, "ro"),
    "-v",
    `${volumeName}:${containerPaths.data}`,
    "-v",
    dockerMount(repositoryRoot, containerRepository),
    "-v",
    dockerMount(tempOutput, containerPaths.output),
    "-e",
    `MTG_REPO_DIR=${containerRepository}`,
    image,
    "node",
    "/usr/local/bin/linux-installed-check.mjs",
  ];
}

export function sha256File(path) {
  return new Promise((done, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.once("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("end", () => done(hash.digest("hex")));
  });
}

export async function verifyChecksum(appImage, digest) {
  const checksumFile = `${appImage}.sha256`;
  let text;
  try {
    text = await readFile(checksumFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { file: null, verified: false };
    throw error;
  }
  const line =
    text
      .split(/\r?\n/u)
      .map((value) => value.trim())
      .find(Boolean) ?? "";
  const match = /^([0-9a-fA-F]{64})(?:[ \t]+\*?(.+))?$/u.exec(line);
  assert(match, `Invalid checksum file: ${checksumFile}`);
  const expected = match[1].toLowerCase();
  if (expected !== digest) {
    throw new Error(`Checksum mismatch for ${basename(appImage)}: expected ${expected}, computed ${digest}`);
  }
  return { file: checksumFile, verified: true, expected };
}

export function parseContainerResult(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid Linux check result JSON: ${error.message}`);
  }
  assert(parsed && typeof parsed === "object", "Invalid Linux check result.");
  assert(Array.isArray(parsed.cases) && parsed.cases.length > 0, "Linux check result carries no cases.");
  const cases = parsed.cases.map((entry) => {
    assert(entry && typeof entry === "object" && typeof entry.name === "string", "Invalid case in Linux check result.");
    const ok = entry.ok === true && entry.status !== "FAIL";
    const seconds = typeof entry.seconds === "number" && Number.isFinite(entry.seconds) ? entry.seconds : 0;
    return {
      name: entry.name,
      status: ok ? "PASS" : "FAIL",
      ok,
      seconds,
      detail: String(entry.detail ?? ""),
      values: entry.values && typeof entry.values === "object" ? entry.values : {},
    };
  });
  return { ...parsed, appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : null, cases };
}

export async function checkLinuxInstalled({
  argv = process.argv.slice(2),
  repositoryRoot = root,
  env = process.env,
  run = runProcess,
  log = console.log,
  volumeName,
  containerName,
  containerTimeoutMs = 24 * 60_000,
} = {}) {
  const options = parseArgs(argv);
  const appImage = resolve(options.appimage);
  let appImageStat;
  try {
    appImageStat = await stat(appImage);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`AppImage not found: ${appImage}`);
    throw error;
  }
  if (!appImageStat.isFile()) throw new Error(`AppImage is not a file: ${appImage}`);

  const digest = await sha256File(appImage);
  const checksum = await verifyChecksum(appImage, digest);

  let dockerInfo;
  try {
    dockerInfo = await run("docker", ["info"], { cwd: repositoryRoot, capture: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("Docker Desktop is needed to check the Linux version.");
    throw error;
  }
  if (dockerInfo.code !== 0) throw new Error("Docker Desktop is not running. Start it, then run this again.");

  const suffix = randomUUID().slice(0, 8);
  const volume = volumeName ?? `mtg-tool-linux-check-${suffix}`;
  const container = containerName ?? `mtg-tool-linux-check-${suffix}`;
  const containerRepository = repositoryContainerPath(repositoryRoot);
  const outputDirectory = options.output ? resolve(options.output) : defaultOutputDirectory(repositoryRoot);
  const tempOutput = await mkdtemp(join(tmpdir(), "archive-linux-check-"));
  let createdVolume = false;
  let pendingError;
  let result;

  try {
    const created = await run("docker", ["volume", "create", volume], { cwd: repositoryRoot, capture: true });
    if (created.code !== 0) throw new Error(`Could not create the check data volume (exit ${created.code}).`);
    createdVolume = true;

    const runResult = await run(
      "docker",
      buildDockerRunArgs({
        appImage,
        repositoryRoot,
        containerRepository,
        volumeName: volume,
        containerName: container,
        tempOutput,
      }),
      { cwd: repositoryRoot, capture: true, timeoutMs: containerTimeoutMs },
    );
    if (runResult.timedOut) {
      await run("docker", ["rm", "-f", container], { cwd: repositoryRoot, capture: true }).catch(() => undefined);
      throw new Error(`Linux check container timed out after ${Math.round(containerTimeoutMs / 1000)}s.`);
    }

    let resultText;
    try {
      resultText = await readFile(join(tempOutput, "linux-result.json"), "utf8");
    } catch (error) {
      const detail = `${runResult.stderr ?? ""}`.trim().slice(-400) || error.message;
      throw new Error(`Linux check container failed (exit ${runResult.code ?? "none"}): ${detail}`);
    }
    const containerResult = parseContainerResult(resultText);

    await mkdir(outputDirectory, { recursive: true });
    const screenshots = [];
    for (const name of await readdir(tempOutput)) {
      if (!name.endsWith(".png")) continue;
      await copyFile(join(tempOutput, name), join(outputDirectory, name));
      screenshots.push(name);
    }

    const ok = containerResult.cases.every((entry) => entry.ok);
    result = {
      format: "mtg-tool-linux-installed-check-v1",
      timestamp: new Date().toISOString(),
      appImage: basename(appImage),
      appImagePath: appImage,
      sha256: digest,
      checksum: {
        file: checksum.file ? resolve(checksum.file) : null,
        verified: checksum.verified,
      },
      appVersion: containerResult.appVersion,
      ok,
      cases: containerResult.cases,
      screenshots,
    };
    await writeFile(join(outputDirectory, resultName), `${JSON.stringify(result, null, 2)}\n`);
    for (const entry of result.cases) {
      log(`${entry.status} ${entry.name} (${entry.seconds.toFixed(1)}s) ${entry.detail}`);
    }
  } catch (error) {
    pendingError = error;
  } finally {
    if (createdVolume) {
      const removed = await run("docker", ["volume", "rm", "-f", volume], {
        cwd: repositoryRoot,
        capture: true,
      }).catch((error) => ({ code: 1, stderr: error.message }));
      if (removed?.code !== 0 && !pendingError) {
        pendingError = new Error(`Could not remove the check data volume ${volume}: ${removed?.stderr ?? ""}`.trim());
      }
    }
    await rm(tempOutput, { recursive: true, force: true });
  }
  if (pendingError) throw pendingError;
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await checkLinuxInstalled();
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
