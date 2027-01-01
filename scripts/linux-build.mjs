import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCatalogBundle } from "../apps/desktop/scripts/build-installer.mjs";
import { parseVersion } from "./release.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const image = "mtg-tool-linux-build";
const volume = "mtg-tool-linux-build";
const usage = "Usage: pnpm desktop:linux [--ref <git ref, default HEAD>] [--version x.y.z] [--output <folder>]";

export function parseArgs(argv) {
  const options = { ref: undefined, version: undefined, output: undefined };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (!["--ref", "--version", "--output"].includes(flag)) assert.fail(usage);
    const value = argv[++index];
    assert(value !== undefined && value !== "" && !value.startsWith("-"), usage);
    const key = flag.slice(2);
    assert(options[key] === undefined, usage);
    options[key] = value;
  }
  return options;
}

export function defaultOutputDirectory(repositoryRoot = root, env = process.env) {
  return resolve(env.MTG_INSTALLER_OUTPUT_DIR ?? join(dirname(repositoryRoot), "..", "o"));
}

export function dockerMount(source, target, mode) {
  const host = process.platform === "win32" ? source.replaceAll("\\", "/") : source;
  return `${host}:${target}${mode ? `:${mode}` : ""}`;
}

export function runProcess(command, args, options = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    if (options.capture) {
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
    }
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill();
        }, options.timeoutMs)
      : undefined;
    timer?.unref();
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (timer) clearTimeout(timer);
      done({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

async function git(runCommand, repositoryRoot, args) {
  const result = await runCommand("git", args, { cwd: repositoryRoot, capture: true });
  assert.equal(result.code, 0, `git ${args.join(" ")} failed`);
  return result.stdout.trimEnd();
}

async function commitFile(runCommand, repositoryRoot, commit, path) {
  const result = await runCommand("git", ["show", `${commit}:${path}`], { cwd: repositoryRoot, capture: true });
  assert.equal(result.code, 0, `Could not read ${path} at ${commit}.`);
  return result.stdout;
}

function sha256File(path) {
  return new Promise((done, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.once("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("end", () => done(hash.digest("hex")));
  });
}

export async function buildLinux({
  argv = process.argv.slice(2),
  repositoryRoot = root,
  env = process.env,
  run = runProcess,
  log = console.log,
  now = () => Date.now(),
} = {}) {
  const started = now();
  const options = parseArgs(argv);
  const requestedRef = options.ref ?? "HEAD";

  const resolved = await run("git", ["rev-parse", "--verify", `${requestedRef}^{commit}`], {
    cwd: repositoryRoot,
    capture: true,
  });
  if (resolved.code !== 0) throw new Error(`Unknown commit: ${requestedRef}`);
  const commit = resolved.stdout.trim();

  if (options.ref === undefined) {
    const status = await git(run, repositoryRoot, ["status", "--porcelain"]);
    if (status.trim() !== "") {
      throw new Error("Uncommitted changes would not be in the build. Commit them or name a commit with --ref.");
    }
  }

  const manifest = JSON.parse(await commitFile(run, repositoryRoot, commit, "package.json"));
  const version = options.version ?? manifest.version;
  parseVersion(version);
  const pnpm = /^pnpm@(.+)$/u.exec(typeof manifest.packageManager === "string" ? manifest.packageManager : "");
  assert(pnpm, "package.json must pin pnpm in packageManager.");

  const migrations = await commitFile(run, repositoryRoot, commit, "packages/data/src/migrations.ts");
  const schema = /export const CURRENT_SCHEMA_VERSION = (\d+);/u.exec(migrations);
  assert(schema, "Could not read CURRENT_SCHEMA_VERSION from packages/data/src/migrations.ts");

  const catalog = resolve(env.MTG_BUNDLED_CATALOG ?? join(repositoryRoot, ".local", "bundled-catalog"));
  await checkCatalogBundle(catalog, Number(schema[1]));

  let info;
  try {
    info = await run("docker", ["info"], { cwd: repositoryRoot, capture: true });
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("Docker Desktop is needed to build the Linux version.");
    throw error;
  }
  if (info.code !== 0) throw new Error("Docker Desktop is not running. Start it, then run this again.");

  const imageSource = join(repositoryRoot, "scripts", "linux-build");
  const builtImage = await run(
    "docker",
    ["build", "--tag", image, "--build-arg", `PNPM_VERSION=${pnpm[1]}`, imageSource],
    { cwd: repositoryRoot },
  );
  if (builtImage.code !== 0) throw new Error(`Docker image build failed (exit ${builtImage.code}).`);

  const gitCommonDir = resolve(repositoryRoot, await git(run, repositoryRoot, ["rev-parse", "--git-common-dir"]));
  const tempOutput = await mkdtemp(join(tmpdir(), "archive-linux-build-"));
  try {
    const container = await run(
      "docker",
      [
        "run",
        "--rm",
        "-v",
        dockerMount(gitCommonDir, "/src", "ro"),
        "-v",
        dockerMount(catalog, "/catalog", "ro"),
        "-v",
        `${volume}:/work`,
        "-v",
        dockerMount(tempOutput, "/out"),
        "-e",
        "MTG_BUNDLED_CATALOG=/catalog",
        image,
        "bash",
        "/usr/local/bin/linux-build.sh",
        commit,
        version,
      ],
      { cwd: repositoryRoot },
    );
    if (container.code !== 0) throw new Error(`Linux build container failed (exit ${container.code}).`);

    const name = `The-Infinite-Archive-${version}-linux-x64.AppImage`;
    const builtFile = join(tempOutput, name);
    const builtStat = await stat(builtFile).catch(() => null);
    if (!builtStat?.isFile() || builtStat.size === 0) {
      throw new Error(`Linux build did not produce ${name}.`);
    }
    const digest = await sha256File(builtFile);
    const outputDirectory = options.output ? resolve(options.output) : defaultOutputDirectory(repositoryRoot, env);
    await mkdir(outputDirectory, { recursive: true });
    const finalFile = join(outputDirectory, name);
    const checksumFile = finalFile + ".sha256";
    const stagedFile = `${finalFile}.partial-${process.pid}`;
    const stagedChecksum = `${checksumFile}.partial-${process.pid}`;
    try {
      await copyFile(builtFile, stagedFile);
      await writeFile(stagedChecksum, `${digest}  ${name}\n`);
      await rename(stagedFile, finalFile);
      await rename(stagedChecksum, checksumFile);
    } catch (error) {
      await Promise.all([rm(stagedFile, { force: true }), rm(stagedChecksum, { force: true })]);
      throw error;
    }

    const durationMs = now() - started;
    log(`Linux AppImage: ${finalFile}`);
    log(`Size: ${builtStat.size} bytes`);
    log(`SHA-256: ${digest}`);
    log(`Duration: ${(durationMs / 1000).toFixed(1)}s`);
    return { path: finalFile, size: builtStat.size, sha256: digest, durationMs };
  } finally {
    await rm(tempOutput, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await buildLinux();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
