import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const roots = ["apps", "packages", "scripts", "tests", "config", "data", "docs", ".codex/skills"];
const ignored = new Set([
  ".git",
  ".local",
  ".codex-remote-attachments",
  "node_modules",
  "dist",
  "coverage",
  "downloads",
  "imports",
  "backups",
  "playwright-report",
  "test-results",
  "third-party",
  "deck-kit",
]);
const packageCommands = new Set([
  "add",
  "audit",
  "bin",
  "config",
  "create",
  "dedupe",
  "dlx",
  "exec",
  "fetch",
  "help",
  "init",
  "install",
  "link",
  "list",
  "ls",
  "outdated",
  "pack",
  "patch",
  "prune",
  "publish",
  "rebuild",
  "remove",
  "root",
  "store",
  "unlink",
  "update",
  "upgrade",
  "version",
  "why",
]);

async function walk(directory, files) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (ignored.has(entry.name)) continue;
      try {
        if ((await lstat(path)).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      await walk(path, files);
    } else if (entry.isFile() && /\.(?:md|json)$/i.test(entry.name)) {
      files.push(path);
    }
  }
}

async function discover(root) {
  const files = [];
  try {
    const entries = (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:md|json)$/i.test(entry.name)) files.push(join(root, entry.name));
    }
  } catch {
    return files;
  }
  for (const directory of roots) {
    const path = join(root, directory);
    if (await linkedComponent(root, path)) continue;
    try {
      if ((await lstat(path)).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    await walk(path, files);
  }
  return [...new Set(files)].sort();
}

// Markdown links and headings outside fenced code are the only prose checked.
function prose(markdown) {
  let fence = null;
  return markdown
    .split(/\r?\n/)
    .map((line) => {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (fence) {
        if (close && close[1][0] === fence.character && close[1].length >= fence.length) fence = null;
        return "";
      }
      if (!open) return line;
      fence = { character: open[1][0], length: open[1].length };
      return "";
    })
    .join("\n");
}

function headingSlug(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/[`*~]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchors(markdown) {
  const body = prose(markdown);
  const result = new Set();
  for (const match of body.matchAll(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi))
    result.add(match[1] ?? match[2] ?? match[3]);
  for (const match of body.matchAll(/<a\b[^>]*\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi))
    result.add(match[1] ?? match[2] ?? match[3]);

  const used = new Set();
  for (const line of body.split(/\r?\n/)) {
    const match = /^\s{0,3}#{1,6}(?:\s+(.*?))?\s*$/.exec(line);
    if (!match?.[1]) continue;
    const base = headingSlug(match[1].replace(/\s+#+\s*$/, "").trim());
    if (!base) continue;
    let slug = base;
    let suffix = 0;
    while (used.has(slug)) slug = `${base}-${++suffix}`;
    used.add(slug);
    result.add(slug);
  }
  return result;
}

function external(target) {
  // Explicit workstation references are outside this repository's validation
  // scope. Never follow them into user skills, private data or credentials.
  if (/^[a-z]:[\\/]/i.test(target)) return true;
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

function destination(raw) {
  const target = raw.trim();
  if (target.startsWith("<")) {
    const end = target.indexOf(">");
    if (end > 0) return target.slice(1, end);
  }
  return target.split(/\s+/)[0];
}

function escapes(root, path) {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
}

async function linkedComponent(root, path) {
  const rel = relative(root, path);
  if (!rel || escapes(root, path)) return null;
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return relative(root, current);
    } catch {
      return null;
    }
  }
  return null;
}

function scriptsOf(pkg) {
  return pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
}

async function readScripts(root) {
  const result = { root: {}, packages: new Map() };
  try {
    if (!(await linkedComponent(root, join(root, "package.json"))))
      result.root = scriptsOf(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
  } catch {
    // The document scan reports an unreadable or malformed manifest.
  }
  for (const parent of ["apps", "packages"]) {
    if (await linkedComponent(root, join(root, parent))) continue;
    let entries = [];
    try {
      entries = await readdir(join(root, parent), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await linkedComponent(root, join(root, parent, entry.name, "package.json"))) continue;
      try {
        const pkg = JSON.parse(await readFile(join(root, parent, entry.name, "package.json"), "utf8"));
        if (pkg.name) result.packages.set(pkg.name, scriptsOf(pkg));
      } catch {
        // Missing or malformed package manifests are reported by the JSON scan.
      }
    }
  }
  return result;
}

function commandError(rel, line, message) {
  return `${rel}: marked command "${line}": ${message}`;
}

function checkPnpm(rel, line, tokens, scripts, errors) {
  let filter = null;
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "--filter" || token === "-F") {
      filter = tokens[index + 1];
      index += 2;
    } else if (token.startsWith("--filter=")) {
      filter = token.slice("--filter=".length);
      index++;
    } else if (token === "--") {
      index++;
    } else if (token.startsWith("-")) {
      index += token === "-C" || token === "--dir" ? 2 : 1;
    } else break;
  }
  let script = tokens[index];
  if (script === "run") script = tokens[index + 1];
  if (!script || packageCommands.has(script)) return;
  if (!filter) {
    if (!(script in scripts.root)) errors.push(commandError(rel, line, `unknown pnpm script "${script}"`));
    return;
  }
  if (!scripts.packages.has(filter)) {
    errors.push(commandError(rel, line, `unknown workspace package "${filter}"`));
    return;
  }
  if (!(script in scripts.packages.get(filter)))
    errors.push(commandError(rel, line, `unknown pnpm script "${script}" for ${filter}`));
}

async function checkCommands(root, rel, body, scripts, errors) {
  for (const match of body.matchAll(/<!--\s*check-commands\s*-->([\s\S]*?)<!--\s*\/check-commands\s*-->/g)) {
    for (const raw of match[1].split(/\r?\n/)) {
      const line = raw
        .replace(/`/g, "")
        .trim()
        .replace(/^(?:[$>]|\d+[.)])\s+/, "");
      if (!line || line.startsWith("#") || line.startsWith("<!--") || /^```|^~~~/.test(line)) continue;
      for (const command of line.split(/\s*(?:&&|\|\|?|;)\s*/)) {
        const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
        if (tokens[0] === "pnpm") checkPnpm(rel, command, tokens, scripts, errors);
        for (const token of tokens) {
          const target = token
            .replace(/^["']|["']$/g, "")
            .replaceAll("\\", "/")
            .replace(/^\.\//, "");
          if (!/^scripts\/[^/]+\.mjs$/.test(target)) continue;
          try {
            const info = await lstat(resolve(root, target));
            if (info.isSymbolicLink()) errors.push(commandError(rel, command, `linked node script "${target}"`));
            else if (!info.isFile()) errors.push(commandError(rel, command, `missing node script "${target}"`));
          } catch {
            errors.push(commandError(rel, command, `missing node script "${target}"`));
          }
        }
      }
    }
  }
}

async function checkLinks(root, file, markdown, cache, errors) {
  const rel = relative(root, file).replaceAll("\\", "/");
  for (const match of prose(markdown).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = destination(match[1]);
    if (!raw || external(raw)) continue;
    let pathPart;
    let fragment;
    try {
      const hash = raw.indexOf("#");
      pathPart = decodeURIComponent(raw.split("#")[0].split("?")[0]);
      fragment = hash < 0 ? "" : decodeURIComponent(raw.slice(hash + 1));
    } catch {
      errors.push(`${rel}: malformed link URI "${raw}"`);
      continue;
    }
    const target = pathPart ? resolve(dirname(file), pathPart) : file;
    if (escapes(root, target)) {
      errors.push(`${rel}: link "${raw}" leaves the project`);
      continue;
    }
    const linked = await linkedComponent(root, target);
    if (linked) {
      errors.push(`${rel}: link "${raw}" uses linked path "${linked}"`);
      continue;
    }
    try {
      await stat(target);
    } catch {
      errors.push(`${rel}: link "${raw}" has no target`);
      continue;
    }
    if (!fragment || !target.toLowerCase().endsWith(".md")) continue;
    try {
      if (!cache.has(target)) cache.set(target, anchors(await readFile(target, "utf8")));
    } catch {
      errors.push(`${rel}: link "${raw}" cannot read its anchor target`);
      continue;
    }
    if (!cache.get(target).has(fragment)) errors.push(`${rel}: link "${raw}" has no anchor "#${fragment}"`);
  }
}

/**
 * Check first-party Markdown and JSON under the project's known source roots.
 * Returns { documents, errors }; callers decide how to report or throw them.
 */
export async function checkDocumentation(root) {
  const base = resolve(root);
  const errors = [];
  const files = await discover(base);
  const scripts = await readScripts(base);
  const cache = new Map();
  let documents = 0;
  for (const file of files) {
    const rel = relative(base, file).replaceAll("\\", "/");
    let body;
    try {
      body = await readFile(file, "utf8");
    } catch (error) {
      errors.push(`${rel}: cannot read document (${error.code ?? "error"})`);
      continue;
    }
    if (file.toLowerCase().endsWith(".json")) {
      try {
        JSON.parse(body);
      } catch (error) {
        errors.push(`${rel}: invalid JSON (${error.message})`);
      }
      continue;
    }
    documents++;
    if (!body.trim()) {
      errors.push(`${rel}: empty document`);
      continue;
    }
    cache.set(file, anchors(body));
    await checkCommands(base, rel, body, scripts, errors);
    await checkLinks(base, file, body, cache, errors);
  }
  return { documents, errors };
}
