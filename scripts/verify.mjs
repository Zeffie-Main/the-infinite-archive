import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { beginArtifact, finishArtifact, initializeArtifacts, maintainArtifacts } from "./artifacts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaces = {
  web: "apps/web",
  api: "apps/api",
  data: "packages/data",
  shared: "packages/shared",
  desktop: "apps/desktop",
};

export function parseOptions(args) {
  const options = { mode: args[0], files: [], tests: [], fix: false };
  if (!["dev", "quick", "check", "full", "format", "fix"].includes(options.mode)) {
    throw new Error("Expected dev, quick, check, full, format, or fix mode.");
  }
  if (options.mode === "quick") {
    options.base = "origin/main";
    if (args.length === 3 && args[1] === "--base" && !args[2].startsWith("--")) options.base = args[2];
    else if (args.length !== 1) throw new Error("Quick checks accept only --base <ref>.");
    return options;
  }
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--fix") {
      options.fix = true;
      continue;
    }
    if (!["--scope", "--file", "--test"].includes(flag) || !args[index + 1] || args[index + 1].startsWith("--")) {
      throw new Error(`Unknown option or missing value: ${flag}`);
    }
    const value = args[++index];
    if (flag === "--scope") {
      if (options.scope || !Object.hasOwn(workspaces, value))
        throw new Error("Choose one scope: web, api, data, shared, desktop.");
      options.scope = value;
    } else {
      options[flag === "--file" ? "files" : "tests"].push(value);
    }
  }
  if (options.mode === "dev") {
    if (!options.scope) throw new Error("Development checks require --scope web|api|data|shared|desktop.");
    if (options.fix && !options.files.length) throw new Error("--fix requires explicit --file targets.");
  } else if (options.mode === "format" || options.mode === "fix") {
    if (!options.files.length || options.scope || options.tests.length || options.fix) {
      throw new Error("Formatting/fixes require --file targets only.");
    }
  } else if (args.length !== 1) {
    throw new Error("Full verification modes do not accept filters or fixes.");
  }
  return options;
}

export function inside(base, input) {
  const destination = resolve(base, input);
  const offset = relative(base, destination);
  if (!offset || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
    throw new Error(`Target must be a file inside ${base}: ${input}`);
  }
  return offset.split(sep).join("/");
}

async function validateTargets(options) {
  options.files = await Promise.all(
    options.files.map(async (input) => {
      const path = inside(root, input);
      if (
        !/^(apps\/[^/]+\/src\/.*\.(?:tsx?|css)|packages\/[^/]+\/src\/.*\.ts|scripts\/.*\.mjs|tests\/.*\.ts|[^/]+\.(?:json|mjs))$/.test(
          path,
        )
      ) {
        throw new Error(`Not a supported development source/configuration file: ${path}`);
      }
      if (!(await stat(join(root, path))).isFile()) throw new Error(`Not a file: ${path}`);
      inside(await realpath(root), await realpath(join(root, path)));
      return path;
    }),
  );
  options.tests = await Promise.all(
    options.tests.map(async (input) => {
      const base = join(root, workspaces[options.scope]);
      const path = inside(base, input);
      if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || !(await stat(join(base, path))).isFile()) {
        throw new Error(`Use an existing test file relative to ${workspaces[options.scope]}: ${input}`);
      }
      return path;
    }),
  );
  return options;
}

const dependencyBuilds = { api: ["shared", "data"], data: ["shared"], web: ["shared"], shared: [], desktop: [] };
// Anything here can change every workspace's behavior, so the affected workspaces run their full suites (D120).
const riskyFile = /(^|\/)(package\.json|pnpm-lock\.yaml)$|config|(^|\/)(fixtures|test-support|setup)([/.]|$)/;

export function resolveBase(base, git = (args) => spawnSync("git", args, { cwd: root, stdio: "ignore" }).status) {
  if (git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]) !== 0) {
    throw new Error(`Base ref "${base}" does not resolve; fetch it or pass --base <ref>.`);
  }
  return base;
}

export function changedFiles(base, git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout) {
  const lists = [
    ["diff", "--name-only", `${base}...HEAD`],
    ["diff", "--name-only", "HEAD"],
    ["ls-files", "--others", "--exclude-standard"],
  ];
  return [...new Set(lists.flatMap((args) => (git(args) ?? "").split(/\r?\n/).filter(Boolean)))].sort();
}

export function quickPlanFor(files, base) {
  if (!files.length) return { stages: [], reminders: [] };
  const underAny = (prefix) => files.some((file) => file.startsWith(`${prefix}/`));
  const inWorkspace = (file) => Object.values(workspaces).some((path) => file.startsWith(`${path}/`));
  // A risky root file (lockfile, base tsconfig, data/fixtures) reaches every workspace; browser and docs files do not.
  const rootRisky = files.some(
    (file) => riskyFile.test(file) && !inWorkspace(file) && !/^(tests|docs|\.github)\/|^playwright/.test(file),
  );
  const affected = Object.keys(workspaces).filter((name) => rootRisky || underAny(workspaces[name]));
  const typechecked = new Set(affected);
  if (affected.includes("shared")) for (const name of ["api", "data", "web"]) typechecked.add(name);
  const risky = files.some((file) => riskyFile.test(file));
  const pnpm = (name, args) => ({ name, args });
  const stages = [];
  if (typechecked.size) stages.push(pnpm("architecture", ["architecture"]));
  // The API's deck-kit tests load the kit library, which is no workspace of its own (#2385).
  const kitReachesApi = underAny("packages/deck-kit/lib") && !affected.includes("api");
  const builds = new Set([...typechecked, ...(kitReachesApi ? ["api"] : [])].flatMap((name) => dependencyBuilds[name]));
  for (const name of ["shared", "data"]) {
    if (builds.has(name)) stages.push(pnpm(`build-${name}`, ["--filter", `@mtg-tool/${name}`, "build"]));
  }
  for (const name of Object.keys(workspaces).filter((name) => typechecked.has(name))) {
    stages.push(pnpm(`typecheck-${name}`, ["--filter", `@mtg-tool/${name}`, "typecheck"]));
    if (affected.includes(name)) {
      const only = risky || name === "data" ? [] : ["--changed", base, "--passWithNoTests"];
      stages.push(pnpm(`tests-${name}`, ["--filter", `@mtg-tool/${name}`, "test", "--reporter=dot", ...only]));
    }
  }
  if (kitReachesApi) {
    stages.push(pnpm("tests-api-deck-kit", ["--filter", "@mtg-tool/api", "test", "--reporter=dot", "src/deck-kit/"]));
  }
  if (underAny("packages/deck-kit"))
    stages.push(pnpm("deck-kit", ["exec", "npm", "--prefix", "packages/deck-kit", "test"]));
  // tsconfig.scripts.json also covers workspace scripts (apps/api/scripts, packages/*/scripts).
  const workspaceScripts = files.some((file) => /^(apps\/api|packages\/[^/]+)\/scripts\//.test(file));
  if (underAny("scripts") || underAny("tests") || workspaceScripts)
    stages.push(pnpm("typecheck-extras", ["typecheck:extras"]));
  if (underAny("scripts")) stages.push(pnpm("test-tooling", ["test:tooling"]));
  if (files.some((file) => file.endsWith(".md") || file.startsWith(".codex/skills/"))) {
    stages.push(pnpm("docs-check", ["exec", "node", "scripts/check.mjs"]));
  }
  stages.push(
    // The whole repo takes under a second, and scripts/ and tests/ belong to no workspace.
    pnpm("lint", ["exec", "biome", "lint", "--diagnostic-level=error", "."]),
    pnpm("format-changed", ["exec", "node", "scripts/format-changed.mjs", base]),
    pnpm("knip", ["exec", "knip"]),
  );
  const specs = files.filter((file) => /^tests\/e2e\/.*\.spec\.[cm]?[jt]sx?$/.test(file));
  return {
    stages,
    reminders: specs.length
      ? [`Browser specs stay manual (D120); run the desktop project for: ${specs.join(", ")}`]
      : [],
  };
}

export function planFor(options) {
  const biome = (command, write = false) => [
    "exec",
    "biome",
    command,
    "--config-path",
    "biome.source.json",
    ...(write ? ["--write"] : []),
    ...options.files,
  ];
  if (options.mode === "check" || options.mode === "full") {
    return [{ name: options.mode, args: [options.mode === "full" ? "check:full" : "check"] }];
  }
  if (options.mode === "format" || options.mode === "fix") {
    return [{ name: options.mode, args: biome(options.mode === "format" ? "format" : "check", true) }];
  }
  const stages = [];
  if (options.fix) stages.push({ name: "safe-fixes", args: biome("check", true) });
  stages.push({ name: "architecture", args: ["architecture"] });
  const dependencies = options.scope === "api" ? ["shared", "data"] : options.scope === "shared" ? [] : ["shared"];
  for (const dependency of dependencies) {
    stages.push({ name: `build-${dependency}`, args: ["--filter", `@mtg-tool/${dependency}`, "build"] });
  }
  stages.push(
    { name: "typecheck", args: ["--filter", `@mtg-tool/${options.scope}`, "typecheck"] },
    { name: "tests", args: ["--filter", `@mtg-tool/${options.scope}`, "test", "--reporter=dot", ...options.tests] },
    { name: "lint", args: ["exec", "biome", "lint", `${workspaces[options.scope]}/src`] },
  );
  if (options.files.length) stages.push({ name: "format", args: biome("format") });
  return stages;
}

export function failureTail(log) {
  return log
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .trim()
    .split(/\r?\n/)
    .slice(-18)
    .map((line) => line.slice(0, 600))
    .join("\n");
}

export async function runPlan(stages, { run, directory, print = console.log }) {
  const results = [];
  for (const stage of stages) {
    const started = Date.now();
    const log = join(directory, `${stage.name}.log`);
    const exitCode = await run(stage.args, log);
    const result = { stage: stage.name, exitCode, seconds: Number(((Date.now() - started) / 1000).toFixed(2)), log };
    results.push(result);
    print(`${exitCode === 0 ? "PASS" : "FAIL"} ${stage.name} (${result.seconds}s)`);
    if (exitCode !== 0) {
      print(failureTail(await readFile(log, "utf8")));
      break;
    }
  }
  const exitCode = results.find((result) => result.exitCode !== 0)?.exitCode ?? 0;
  await writeFile(
    join(directory, "summary.json"),
    `${JSON.stringify({ exitCode, plannedStages: stages.length, results }, null, 2)}\n`,
  );
  print(`Logs: ${directory}`);
  if (results.length < stages.length) print(`${stages.length - results.length} later stages not run after failure.`);
  return exitCode;
}

async function main() {
  const options = await validateTargets(parseOptions(process.argv.slice(2)));
  let quick;
  if (options.mode === "quick") {
    quick = quickPlanFor(changedFiles(resolveBase(options.base)), options.base);
    if (!quick.stages.length) return console.log("nothing to check");
    for (const reminder of quick.reminders) console.log(reminder);
  }
  const pnpmEntry = process.env.npm_execpath;
  if (!pnpmEntry)
    throw new Error("Run this workflow through its pnpm script (for example, pnpm check:dev --scope web).");
  const directory = join(
    root,
    ".local",
    "tooling",
    `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}`,
  );
  await initializeArtifacts(root);
  const artifact = await beginArtifact({
    root,
    path: directory,
    kind: "verification",
    group: `verify:${options.mode}:${options.scope || "all"}`,
  });
  const run = (args, log) =>
    new Promise((resolveRun, reject) => {
      const output = createWriteStream(log);
      output.once("error", reject);
      output.once("open", () => {
        output.write(`pnpm ${args.join(" ")}\n`);
        const binary = pnpmEntry.endsWith(".exe") ? pnpmEntry : process.execPath;
        const child = spawn(binary, pnpmEntry.endsWith(".exe") ? args : [pnpmEntry, ...args], {
          cwd: root,
          shell: false,
          windowsHide: true,
          env: { ...process.env, NO_COLOR: "1" },
        });
        child.stdout.pipe(output, { end: false });
        child.stderr.pipe(output, { end: false });
        child.once("error", (error) => output.write(`${error.message}\n`));
        child.once("close", (code, signal) =>
          output.end(signal ? `Terminated by ${signal}\n` : "", () => resolveRun(code ?? 1)),
        );
      });
    });
  try {
    process.exitCode = await runPlan(quick ? quick.stages : planFor(options), { run, directory });
  } catch (error) {
    process.exitCode = 1;
    throw error;
  } finally {
    await finishArtifact(root, artifact.id, process.exitCode === 0 ? "passed" : "failed");
    const maintenance = await maintainArtifacts(root);
    if (maintenance.error || maintenance.results?.some((item) => item.action === "blocked")) process.exitCode ||= 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
