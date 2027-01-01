import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeVersion = "24.21.0";
const cache = join(root, ".local/native-guard-build");
const pins = {
  [`node-v${nodeVersion}-headers.tar.gz`]: "57c6bee2e30bbbee5bd51d6cc343eb992e174b56a2a1d0eab7a7510771c20ea2",
  "node.lib": "a0a84aa03917b578d286010b7521837e9ff1136ffb2e4a406c14316c33fd06f7",
};
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const errorReason = (error) =>
  error instanceof Error
    ? error.cause instanceof Error && error.cause.message
      ? error.cause.message
      : error.message
    : String(error);

export async function ensureGuardInputs({ directory, fetchImpl = fetch, pins: inputPins = pins } = {}) {
  mkdirSync(directory, { recursive: true });
  for (const [name, expected] of Object.entries(inputPins)) {
    const path = join(directory, name);
    if (existsSync(path) && sha256(path) === expected) continue;
    const part = `${path}.part`;
    const url = `https://nodejs.org/dist/v${nodeVersion}/${name === "node.lib" ? "win-x64/" : ""}${name}`;
    let response;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      rmSync(part, { force: true });
      throw new Error(`Missing official Node build input ${path}; see native guard runbook (${errorReason(error)})`, {
        cause: error,
      });
    }
    if (!response.ok) {
      rmSync(part, { force: true });
      throw new Error(`Missing official Node build input ${path}; see native guard runbook (HTTP ${response.status})`);
    }
    try {
      writeFileSync(part, Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      rmSync(part, { force: true });
      throw new Error(`Missing official Node build input ${path}; see native guard runbook (${errorReason(error)})`, {
        cause: error,
      });
    }
    if (sha256(part) !== expected) {
      rmSync(part, { force: true });
      throw new Error(`Node build input hash mismatch: ${name} (expected SHA-256 ${expected})`);
    }
    renameSync(part, path);
  }
}

async function main() {
  const ifNeeded = process.argv.includes("--if-needed");
  if (ifNeeded && (process.platform !== "win32" || process.arch !== "x64")) return;
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Catalog file guard requires native Windows x64");
  const output = join(root, "packages/data/dist/native");
  const source = join(root, "packages/data/native/catalog-file-guard.cc");
  const binary = join(output, "catalog-file-guard.node");
  const receiptPath = join(output, "catalog-file-guard.build.json");
  if (ifNeeded && existsSync(binary) && existsSync(receiptPath)) {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    if (
      receipt.format === "mtg-tool-catalog-file-guard-build-v1" &&
      receipt.napi === 8 &&
      receipt.nodeHeaders === nodeVersion &&
      receipt.platform === process.platform &&
      receipt.architecture === process.arch &&
      JSON.stringify(receipt.inputs) === JSON.stringify(pins) &&
      receipt.sourceSha256 === sha256(source) &&
      receipt.binarySha256 === sha256(binary)
    )
      return;
  }
  await ensureGuardInputs({ directory: cache });
  const extract = spawnSync("tar", ["-xzf", join(cache, `node-v${nodeVersion}-headers.tar.gz`), "-C", cache], {
    windowsHide: true,
    encoding: "utf8",
  });
  if (extract.status !== 0) throw new Error(extract.stderr || "Cannot extract pinned native headers");
  const vswhere = join(
    process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe",
  );
  const discovery = spawnSync(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  if (discovery.status !== 0 || !discovery.stdout.trim())
    throw new Error("Install Visual Studio C++ x64 build tools before building the guard");
  const vcRoot = join(discovery.stdout.trim(), "VC/Tools/MSVC");
  const vc = join(vcRoot, readdirSync(vcRoot).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]);
  const kits = join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "Windows Kits/10");
  const sdk = readdirSync(join(kits, "Include"))
    .filter((version) => existsSync(join(kits, "Lib", version, "um/x64/kernel32.lib")))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  if (!sdk) throw new Error("Windows SDK x64 is missing");
  mkdirSync(output, { recursive: true });
  const env = {
    ...process.env,
    INCLUDE: [
      join(cache, `node-v${nodeVersion}/include/node`),
      join(vc, "include"),
      ...["ucrt", "shared", "um"].map((part) => join(kits, "Include", sdk, part)),
    ].join(";"),
    LIB: [join(vc, "lib/x64"), ...["ucrt", "um"].map((part) => join(kits, "Lib", sdk, part, "x64"))].join(";"),
  };
  const build = spawnSync(
    join(vc, "bin/Hostx64/x64/cl.exe"),
    [
      "/nologo",
      "/std:c++17",
      "/EHsc",
      "/W4",
      "/WX",
      "/O2",
      "/MT",
      "/LD",
      "/DNAPI_VERSION=8",
      "/DNODE_GYP_MODULE_NAME=catalog_file_guard",
      source,
      `/Fo${join(cache, "catalog-file-guard.obj")}`,
      "/link",
      join(cache, "node.lib"),
      "kernel32.lib",
      "crypt32.lib",
      `/OUT:${binary}`,
      `/IMPLIB:${join(cache, "catalog-file-guard.lib")}`,
    ],
    { env, cwd: cache, windowsHide: true, encoding: "utf8" },
  );
  if (build.status !== 0) throw new Error(build.stdout + build.stderr);
  writeFileSync(
    receiptPath,
    JSON.stringify(
      {
        format: "mtg-tool-catalog-file-guard-build-v1",
        nodeHeaders: nodeVersion,
        napi: 8,
        platform: "win32",
        architecture: "x64",
        compiler: vc,
        sdk,
        inputs: pins,
        sourceSha256: sha256(source),
        binarySha256: sha256(binary),
      },
      null,
      2,
    ) + "\n",
  );
  console.log("Built Windows catalog file guard with pinned Node headers and native C++ tools.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
