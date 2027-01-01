// DESKTOP-01 isolated deployment spike; not an installer or selected-store launcher.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectRuntimeProofCode,
  runtimeProductionCodeRoots,
  runtimeProofCodeAssets,
  runtimeProofCodeRoots,
} from "./runtime-code-closure.mjs";
import { checkNoticeInventory, licenseText, runtimeNodeFile, runtimeNoticePins } from "./runtime-bundle-integrity.mjs";

const licenseAllowlist = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "BlueOak-1.0.0"]);

function allowsLicense(expression, allowlist) {
  const tokens = expression.match(/[^\s()]+|[()]/gu) ?? [];
  let index = 0;
  // SPDX AND binds more tightly than OR. Consume both sides even when the result is already known.
  function parse(minPrecedence) {
    const token = tokens[index++];
    let allowed;
    if (token === "(") {
      allowed = parse(1);
      if (tokens[index++] !== ")") return undefined;
    } else if (token && /^[a-z0-9][a-z0-9.+-]*$/iu.test(token) && !["AND", "OR", "WITH"].includes(token)) {
      allowed = allowlist.has(token);
    }
    while (allowed !== undefined) {
      const operator = tokens[index];
      const precedence = operator === "AND" ? 2 : operator === "OR" ? 1 : 0;
      if (precedence < minPrecedence) break;
      index++;
      const right = parse(precedence + 1);
      if (right === undefined) return undefined;
      allowed = operator === "AND" ? allowed && right : allowed || right;
    }
    return allowed;
  }
  return parse(1) === true && index === tokens.length;
}

export function checkLicenses(entries, allowlist) {
  const failures = [];
  for (const { name, version, path, declaredLicense } of entries) {
    const label = `${name}@${version} (${path})`;
    if (!declaredLicense?.trim()) failures.push(`${label}: no license`);
    else if (!allowsLicense(declaredLicense, allowlist)) {
      failures.push(`${label}: license "${declaredLicense}" not in allowlist`);
    }
  }
  return failures;
}

export function renderNotices(entries, readText) {
  const packages = new Map();
  for (const entry of entries) {
    const id = `${entry.name}@${entry.version}`;
    if (!packages.has(id)) packages.set(id, { license: entry.declaredLicense, notices: new Map() });
    const { notices } = packages.get(id);
    for (const { file, sha256 } of entry.rootNoticeFiles) {
      const path = `${entry.path}/${file}`;
      const key = sha256 ? `${file}:${sha256}` : path;
      if (!notices.has(key)) notices.set(key, { file, path });
    }
  }
  const blocks = ["Third-party notices for The Infinite Archive"];
  for (const id of [...packages.keys()].sort()) {
    const { license, notices } = packages.get(id);
    const lines = [`Package: ${id}`, `License: ${license}`];
    for (const { file, path } of notices.values()) lines.push(`--- ${file} ---\n${readText(path)}`);
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n") + "\n";
}

function* moduleAncestors(from, root) {
  let current = resolve(from);
  for (;;) {
    if (basename(current) !== "node_modules") yield current;
    const next = dirname(current);
    if (current === root || next === current) return;
    current = next;
  }
}

function lookupPaths(root, requester, name) {
  return [...moduleAncestors(requester, root)].map((directory) => join(directory, "node_modules", name));
}

export function placePackages(root, roots, sources) {
  const placed = new Map([...roots].map(([name, source]) => [join(root, "node_modules", name), { name, source }]));
  function shadowsDependency(target, name, source) {
    for (const [requester, placement] of placed) {
      const expected = sources.get(placement.source).dependencies.get(name);
      if (expected === undefined || expected === source) continue;
      const paths = lookupPaths(root, requester, name);
      const candidate = paths.indexOf(target);
      const previous = paths.findIndex((path) => placed.has(path));
      if (candidate >= 0 && candidate < previous && placed.get(paths[previous]).source === expected) return true;
    }
    return false;
  }

  // Seed all workspace roots first, then visit new placements in insertion order.
  for (const [requester, placement] of placed) {
    for (const [name, source] of sources.get(placement.source).dependencies) {
      const paths = lookupPaths(root, requester, name);
      const visible = paths.find((path) => placed.has(path));
      if (placed.get(visible)?.source === source) continue;
      const target = [...moduleAncestors(requester, root)].reverse().find((directory) => {
        if (directory !== root && !placed.has(directory)) return false;
        const candidate = join(directory, "node_modules", name);
        return (
          !placed.has(candidate) &&
          paths.find((path) => path === candidate || placed.has(path)) === candidate &&
          !shadowsDependency(candidate, name, source)
        );
      });
      assert(target, `Cannot place ${name} from ${source} for ${requester}`);
      placed.set(join(target, "node_modules", name), { name, source });
    }
  }
  return placed;
}

export function verifyPackageResolution(root, staged, sources, manifests = staged) {
  for (const [requester, { name, source }] of staged) {
    for (const [dependency, expected] of sources.get(source).dependencies) {
      const path = lookupPaths(root, requester, dependency).find((candidate) => manifests.has(candidate));
      const actual = staged.get(path)?.source;
      assert.equal(
        actual,
        expected,
        `${name} at ${requester} resolves ${dependency} to ${actual ?? "<unknown source>"} via ${path ?? "<missing>"}; expected ${expected}`,
      );
    }
  }
}

if (import.meta.main) await stage();

async function stage() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve("tsx/package.json"))("esbuild");
  const options = process.argv.slice(3);
  assert(
    process.argv.length >= 3 &&
      options.length <= 1 &&
      options.every((value) => ["--canonical-dist", "--code-closure", "--production"].includes(value)),
    "Expected an absent output directory and optional --canonical-dist, --code-closure or --production",
  );
  const canonicalDist = options.includes("--canonical-dist"),
    production = options.includes("--production"), // the production profile is the code closure without proof-only roots and files
    codeClosure = production || options.includes("--code-closure");
  const codeRoots = production ? runtimeProductionCodeRoots : runtimeProofCodeRoots;
  let vendorNames = null; // production keeps only vendor packages the closure imports
  assert(
    ["win32", "linux"].includes(process.platform) && process.arch === "x64",
    "Windows x64 or Linux x64 only; macOS is tracked in #1500",
  );
  const requestedDestination = resolve(process.argv[2]);
  // Resolve the existing parent before creating anything: an alias into the source
  // tree must not recursively copy the producer's own output or borrow dependencies.
  const destination = join(await realpath(dirname(requestedDestination)), basename(requestedDestination));
  const canonicalRoot = await realpath(root);
  const contains = (parent, child) => {
    const path = relative(parent, child);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  assert(
    !contains(canonicalRoot, destination) && !contains(destination, canonicalRoot),
    "Output must be outside the repository and must not contain it",
  );
  if (existsSync(join(root, ".git")) && process.env.ARCHIVE_ARTIFACT_CHILD !== process.argv[1]) {
    const { runManagedProducer } = await import("./artifact-run.mjs");
    process.exit(
      await runManagedProducer({
        path: destination,
        kind: "runtime-bundle",
        group: `runtime-stage:${production ? "production" : codeClosure ? "closure" : canonicalDist ? "canonical" : "source"}`,
      }),
    );
  }
  await mkdir(destination); // Refuse even an existing empty target; retain partial failure for diagnosis.
  const records = [];
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  async function emit(path, bytes) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: "wx" });
    records.push({ path: relative(destination, path).replaceAll("\\", "/"), size: bytes.length, sha256: sha(bytes) });
  }
  async function copyTree(from, to, transpile = false) {
    for (const entry of await readdir(from, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name.startsWith(".") ||
        /\.test\.|\.d\.ts(?:\.map)?$/u.test(entry.name)
      )
        continue;
      const source = join(from, entry.name);
      const target = join(to, entry.name);
      assert(!entry.isSymbolicLink(), "Workspace runtime inputs must be regular files/directories");
      if (entry.isDirectory()) await copyTree(source, target, transpile);
      else if (transpile && entry.name.endsWith(".ts")) {
        const code = await readFile(source, "utf8");
        const outputPath = target.replace(/\.ts$/u, ".js");
        const sourcePath = relative(root, source).replaceAll("\\", "/");
        if (canonicalDist && /^(?:packages\/(?:data|shared)|apps\/api)\/src\//u.test(sourcePath)) {
          assert(!/export\s+default|\bas\s+default\b/u.test(code), "Canonical proof expects named workspace exports");
          const compiledPath = join(destination, sourcePath.replace("/src/", "/dist/").replace(/\.ts$/u, ".js"));
          await stat(compiledPath); // A current build is required, never compile a guessed substitute.
          const modulePath = relative(dirname(outputPath), compiledPath).replaceAll("\\", "/");
          await emit(
            outputPath,
            Buffer.from(`export * from "${modulePath.startsWith(".") ? modulePath : "./" + modulePath}";\n`),
          );
        } else {
          const output = esbuild.transformSync(code, {
            loader: "ts",
            format: "esm",
            target: "node24",
            sourcefile: sourcePath,
          });
          await emit(outputPath, Buffer.from(output.code));
        }
      } else await emit(target, await readFile(source));
    }
  }
  await emit(
    join(destination, "package.json"),
    Buffer.from(JSON.stringify({ name: "archive-runtime-proof", private: true, type: "module" }) + "\n"),
  );
  await emit(join(destination, runtimeNodeFile()), await readFile(process.execPath));
  await chmod(join(destination, runtimeNodeFile()), 0o755); // a no-op on Windows; Linux must execute it
  if (codeClosure) {
    const provenance = await readFile(join(root, "third-party/node-v24.21.0/provenance.json"));
    const notice = JSON.parse(provenance.toString("utf8"));
    const license = await readFile(join(root, "third-party/node-v24.21.0/LICENSE"));
    assert.equal(process.version, notice.version, "Code-closure proof needs its reviewed Node notice/version");
    assert.equal(
      sha(await readFile(process.execPath)),
      process.platform === "win32" ? notice.nodeSha256 : notice.nodeSha256Linux,
      "Copied Node differs from the reviewed official checksum",
    );
    assert.equal(sha(license), notice.licenseSha256, "Node notice bytes changed");
    await emit(join(destination, "runtime", "LICENSE"), license);
    await emit(join(destination, "runtime", "node-provenance.json"), provenance);
  }
  for (const workspace of ["packages/shared", "packages/data", "apps/api"]) {
    await emit(join(destination, workspace, "package.json"), await readFile(join(root, workspace, "package.json")));
    if (!codeClosure) {
      await copyTree(join(root, workspace, "dist"), join(destination, workspace, "dist"));
      await copyTree(join(root, workspace, "src"), join(destination, workspace, "src"), true);
    }
  }
  if (codeClosure) {
    const closure = await collectRuntimeProofCode(root, esbuild, codeRoots);
    if (production) vendorNames = closure.vendor;
    for (const input of closure) {
      const bytes = await readFile(join(root, input));
      if (input.endsWith(".ts")) {
        const output = esbuild.transformSync(bytes.toString("utf8"), {
          loader: "ts",
          format: "esm",
          target: "node24",
          sourcefile: input,
        });
        await emit(join(destination, input.replace(/\.ts$/u, ".js")), Buffer.from(output.code));
      } else await emit(join(destination, input), bytes);
    }
    for (const asset of runtimeProofCodeAssets) await emit(join(destination, asset), await readFile(join(root, asset)));
    // The store builder fingerprints these exact source bytes (bootstrap and candidate identity), so they ship beside the transpiled code.
    for (const directory of ["packages/data/src", "packages/shared/src"])
      await copyTree(join(root, directory), join(destination, directory));
    for (const file of [
      ...[
        "catalog-production-bootstrap.ts",
        "catalog-production-candidate.ts",
        "catalog-production-candidate-replay.ts",
        "catalog-production-candidate-schema.ts",
        "catalog-production-conversion.ts",
        "catalog-conversion-safety.ts",
        "catalog-migration-audit.ts",
        "catalog-migration-split-converter.ts",
      ].map((name) => `packages/data/scripts/${name}`),
      "packages/data/native/catalog-file-guard.cc",
      "pnpm-lock.yaml",
    ])
      await emit(join(destination, file), await readFile(join(root, file)));
    await copyTree(join(root, "packages/data/drizzle"), join(destination, "packages/data/drizzle")); // migrations the store builder replays
    // The Windows file guard; Linux builds none and uses the TypeScript guard instead.
    if (process.platform === "win32")
      await copyTree(join(root, "packages/data/dist/native"), join(destination, "packages/data/dist/native"));
  } else {
    await copyTree(join(root, "packages/data/scripts"), join(destination, "packages/data/scripts"), true);
    await copyTree(join(root, "apps/api/scripts"), join(destination, "apps/api/scripts"), true);
  }
  await copyTree(join(root, "apps/web/dist"), join(destination, "apps/web/dist"));
  for (const file of production
    ? ["runtime-bundle-integrity.mjs"]
    : [
        "runtime-shell-proof.cjs",
        "runtime-shell-result.mjs",
        "runtime-bundle-integrity.mjs",
        "run-runtime-shell-proof.mjs",
        "runtime-job.ps1",
        "runtime-job.cs",
      ]) {
    await emit(join(destination, "scripts", file), await readFile(join(root, "scripts", file)));
  }

  const roots = new Map();
  const resolvePackage = async (name, from) => {
    let current = resolve(from);
    for (;;) {
      const candidate = join(current, "node_modules", name);
      try {
        await stat(join(candidate, "package.json"));
        return await realpath(candidate);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const next = dirname(current);
      if (next === current) throw new Error(`Cannot resolve required package ${name}`);
      current = next;
    }
  };
  for (const workspace of ["apps/api", "packages/data", "packages/shared"]) {
    const manifest = JSON.parse(await readFile(join(root, workspace, "package.json"), "utf8"));
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (!name.startsWith("@mtg-tool/") && (!vendorNames || vendorNames.has(name)))
        roots.set(name, await resolvePackage(name, join(root, workspace)));
    }
  }
  const sources = new Map();
  const pendingSources = new Set(roots.values());
  for (const source of pendingSources) {
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    const dependencies = new Map();
    const optional = manifest.optionalDependencies ?? {};
    for (const dependency of new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(optional)])) {
      try {
        const dependencySource = await resolvePackage(dependency, source);
        dependencies.set(dependency, dependencySource);
        pendingSources.add(dependencySource);
      } catch (error) {
        if (Object.hasOwn(optional, dependency)) continue;
        throw error;
      }
    }
    sources.set(source, { version: manifest.version, dependencies });
  }

  // Copy only planned placements; vendor directories cannot bring implicit node_modules with them.
  const packages = [];
  const staged = placePackages(destination, roots, sources);
  for (const [target, { name, source }] of staged) {
    await cp(source, target, {
      recursive: true,
      dereference: true,
      filter: (path) => !relative(source, path).split(sep).includes("node_modules"),
    });
    packages.push({
      name,
      version: sources.get(source).version,
      path: relative(destination, target).replaceAll("\\", "/"),
    });
  }
  if (codeClosure) {
    const entries = [];
    for (const item of packages) {
      const directory = join(destination, item.path);
      const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      const notices = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && /^(?:licen[cs]e|copying|notice|copyright)(?:$|[._-])/iu.test(entry.name)) {
          const bytes = await readFile(join(directory, entry.name));
          notices.push({ file: entry.name, bytes: bytes.length, sha256: sha(bytes) });
        }
      }
      entries.push({ ...item, declaredLicense: licenseText(metadata), rootNoticeFiles: notices });
    }
    // Keep published vendor bytes intact. A separately pinned upstream notice
    // supplements an omitted root file without claiming blanket release clearance.
    const noticeDirectory = "third-party/drizzle-orm-0.45.2";
    const provenanceBytes = await readFile(join(root, noticeDirectory, "provenance.json"));
    const provenance = JSON.parse(provenanceBytes.toString("utf8"));
    const licenseBytes = await readFile(join(root, noticeDirectory, "LICENSE"));
    assert.equal(provenance.format, "archive-upstream-notice-v1");
    assert.equal(provenance.name, "drizzle-orm");
    assert.equal(provenance.version, "0.45.2");
    assert(
      entries.some((item) => item.name === provenance.name && item.version === provenance.version),
      "Upstream notice package version changed",
    );
    assert.equal(sha(licenseBytes), provenance.licenseSha256, "Upstream license bytes changed");
    assert.equal(provenance.distributionClearance, false);
    const supplementalPath = "runtime/notices/drizzle-orm-0.45.2";
    await emit(join(destination, supplementalPath, "LICENSE"), licenseBytes);
    await emit(join(destination, supplementalPath, "provenance.json"), provenanceBytes);
    // Written before the production check so a refused bundle keeps the inventory for review.
    await emit(
      join(destination, "runtime", "third-party-inventory.json"),
      Buffer.from(
        JSON.stringify(
          {
            format: "archive-runtime-notice-inventory-v1",
            entries,
            placements: entries.length,
            uniquePackages: new Set(entries.map((item) => `${item.name}@${item.version}`)).size,
            missingDeclaredLicense: entries.filter((item) => item.declaredLicense === null).map((item) => item.path),
            missingRootNotice: entries.filter((item) => !item.rootNoticeFiles.length).map((item) => item.path),
            supplementalNotices: [
              {
                name: provenance.name,
                version: provenance.version,
                path: supplementalPath,
                sha256: provenance.licenseSha256,
                sourceUrl: provenance.sourceUrl,
              },
            ],
            node: {
              version: process.version,
              noticeFile: "runtime/LICENSE",
              sha256: sha(await readFile(join(root, "third-party/node-v24.21.0/LICENSE"))),
            },
            // Shipped first-party source (store-fingerprint inputs, workspace code, web build); no third-party licence applies.
            firstParty: [
              ...new Set(
                records
                  .filter((file) => !/^(?:node_modules|runtime)\//u.test(file.path))
                  .map((file) => file.path.split("/").slice(0, 2).join("/")),
              ),
            ].sort(),
            distributionClearance: false,
            scope:
              "Package declarations and exact copied root notice files only; nested/embedded notices and release permission require review",
          },
          null,
          2,
        ) + "\n",
      ),
    );
    if (production) {
      const failures = checkLicenses(entries, licenseAllowlist);
      assert(failures.length === 0, `Third-party license check failed:\n${failures.join("\n")}`);
      checkNoticeInventory(entries, runtimeNoticePins);
      // #2286: the bundled reference decks carry their own shipped credits.
      const dataSourceNotices = [
        ["MTGJSON", "reference-precons", "third-party/data-sources/MTGJSON.txt", "MIT"],
        [
          "pfirpfel-commander-decks",
          "Michael-Kuenzli",
          "third-party/data-sources/pfirpfel-commander-decks.txt",
          "CC-BY-4.0",
        ],
        ["cEDH-Decklist-Database", "AverageDragon", "third-party/data-sources/cEDH-Decklist-Database.txt", "MIT"],
      ];
      const dataNoticeEntries = [];
      for (const [name, version, source, license] of dataSourceNotices) {
        const bytes = await readFile(join(root, source));
        const noticePath = `runtime/notices/data-sources/${name}`;
        const file = "NOTICE.txt";
        await emit(join(destination, noticePath, file), bytes);
        dataNoticeEntries.push({
          name,
          version,
          path: noticePath,
          declaredLicense: license,
          rootNoticeFiles: [{ file, sha256: sha(bytes) }],
        });
      }
      const notices = renderNotices(
        [
          ...entries,
          {
            name: provenance.name,
            version: provenance.version,
            path: supplementalPath,
            rootNoticeFiles: [{ file: "LICENSE", sha256: provenance.licenseSha256 }],
          },
          ...dataNoticeEntries,
          {
            name: "Node.js",
            version: process.versions.node,
            path: "runtime",
            declaredLicense: "MIT (with bundled third-party notices)",
            rootNoticeFiles: [{ file: "LICENSE" }],
          },
        ],
        (path) => readFileSync(join(destination, path), "utf8"),
      );
      await emit(join(destination, "THIRD-PARTY-NOTICES.txt"), Buffer.from(notices));
    }
  }
  for (const name of ["data", "shared"]) {
    const target = join(destination, "node_modules/@mtg-tool", name);
    await emit(
      join(target, "package.json"),
      Buffer.from(JSON.stringify({ name: `@mtg-tool/${name}`, type: "module", exports: "./index.js" }) + "\n"),
    );
    await emit(join(target, "index.js"), Buffer.from(`export * from "../../../packages/${name}/dist/index.js";\n`));
  }
  // Include all third-party bytes in the receipt, not merely their package labels.
  const manifests = new Set();
  async function inventory(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), "Portable proof must not depend on junctions/symlinks");
      const child = join(path, entry.name);
      if (entry.isDirectory()) await inventory(child);
      else {
        if (entry.name === "package.json") manifests.add(path);
        const key = relative(destination, child).replaceAll("\\", "/");
        if (!records.some((item) => item.path === key)) {
          const bytes = await readFile(child);
          records.push({ path: key, size: bytes.length, sha256: sha(bytes) });
        }
      }
    }
  }
  await inventory(join(destination, "node_modules"));
  verifyPackageResolution(destination, staged, sources, manifests);
  records.sort((a, b) => a.path.localeCompare(b.path));
  const receipt = {
    format: "archive-runtime-proof-v1",
    canonicalDist,
    profile: production ? "production" : undefined,
    codeClosure: codeClosure
      ? {
          profile: production ? "production-closure-allowlist" : "internal-proof-static-plus-declared-assets",
          roots: codeRoots,
          productionAllowlist: production,
        }
      : undefined,
    node: process.version,
    abi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    compiler: esbuild.version,
    entry: "apps/api/scripts/catalog-production-server.js",
    packages,
    files: records,
    totalBytes: records.reduce((sum, file) => sum + file.size, 0),
    excludesPrivateData: true,
    installer: false,
  };
  await writeFile(join(destination, "runtime-proof.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
  console.log(
    JSON.stringify({
      status: "staged",
      files: records.length,
      packages: packages.length,
      bytes: receipt.totalBytes,
      node: receipt.node,
    }),
  );
}
