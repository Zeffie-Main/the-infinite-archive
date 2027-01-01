import { execFileSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";

const DOC_BUDGET_BYTES = 1_000_000;
const DECK_KIT_DOC_BUDGET_BYTES = 400_000;
const FILE_CAP_BYTES = 40_000;
// Set from post-sweep sizes (#690); raise a cap only with a reason, and drop it when the doc shrinks or retires.
const FILE_CAP_EXCEPTIONS = {
  "docs/DECISIONS.md": 103_000, // #2286: D139 added a decision row (#1492 raised it for D136)
  "docs/CHANGELOG.md": 200_000,
  "docs/ACTIVE_STATE.md": 2_000,
  "docs/DECK_BUILDER_DESIGN.md": 95_000, // active Build mode design; retire with #669's work
  "docs/DECK_STORAGE.md": 45_000,
  "packages/deck-kit/docs/ANALYZE_CONTRACT.md": 50_000,
};
const CHANGELOG_WINDOW_DAYS = 8;
const FORBIDDEN_DIRS = ["docs/reports/", "docs/evidence/", "packages/deck-kit/docs/research/"];
const LOCAL_ALLOWLIST = [
  "catalog",
  "native-guard-build",
  "managed-artifacts",
  "smoke",
  "logs",
  "application-selection.json",
  "checkpoint.md",
  "qa",
  "tooling",
  ".application-selection.json.managed-backups",
];

export async function checkDocFootprint(
  root,
  {
    files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean),
    readSize = async (file) => (await stat(join(root, file))).size,
    readText = (file) => readFile(join(root, file), "utf8"),
    localEntries = async () =>
      readdir(join(root, ".local")).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }),
  } = {},
) {
  const errors = [];
  const notes = [];
  for (const [tree, budget] of [
    ["docs/", DOC_BUDGET_BYTES],
    ["packages/deck-kit/docs/", DECK_KIT_DOC_BUDGET_BYTES],
  ]) {
    let bytes = 0;
    for (const file of files.filter((name) => name.startsWith(tree))) {
      const size = await readSize(file);
      bytes += size;
      if (FORBIDDEN_DIRS.some((dir) => file.startsWith(dir))) errors.push(`Forbidden directory: ${file}`);
      if (file.endsWith(".md")) {
        if (/20\d\d-?\d\d-?\d\d/.test(basename(file))) errors.push(`Dated filename: ${file}`);
        const cap = FILE_CAP_EXCEPTIONS[file] ?? FILE_CAP_BYTES;
        if (size > cap) errors.push(`File cap: ${file}: ${size} bytes exceeds ${cap}`);
      }
    }
    if (bytes > budget) errors.push(`Tree budget: ${tree}: ${bytes} bytes exceeds ${budget}`);
  }
  const dates = [...(await readText("docs/CHANGELOG.md")).matchAll(/^## (\d{4}-\d{2}-\d{2})\b/gm)].map(
    (match) => match[1],
  );
  const valid = dates.filter(
    (date) => !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date,
  );
  if (!dates.length || valid.length !== dates.length) errors.push("Changelog: missing or invalid dates");
  if (valid.length) {
    const newest = Math.max(...valid.map(Date.parse));
    const old = valid.filter((date) => newest - Date.parse(date) > CHANGELOG_WINDOW_DAYS * 86400000).sort();
    if (old.length)
      errors.push(
        `Changelog: ${old.length} entries older than ${CHANGELOG_WINDOW_DAYS} days; oldest ${old[0]}. Trim to the newest 7 days (D118); git keeps them.`,
      );
  }
  for (const entry of await localEntries())
    if (!LOCAL_ALLOWLIST.includes(entry) && !entry.startsWith("first-run-"))
      notes.push(`Unrecognized .local entry: ${entry}`);
  return { errors, notes };
}
