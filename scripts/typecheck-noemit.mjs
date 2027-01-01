import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const projects = ["packages/shared", "packages/data", "apps/api", "apps/web"];
const builtDependencies = ["packages/shared/dist/index.d.ts", "packages/data/dist/index.d.ts"];

if (!existsSync(tsc)) {
  console.error("TypeScript is missing. Run pnpm install --frozen-lockfile.");
  process.exit(1);
}

const missing = builtDependencies.filter((path) => !existsSync(join(root, path)));
if (missing.length > 0) {
  console.error(
    `Workspace declarations are missing: ${missing.join(", ")}. Run pnpm build once before the no-emit check.`,
  );
  process.exit(1);
}

for (const project of projects) {
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", join(root, project), "--noEmit", "--composite", "false", "--incremental", "false", "--pretty", "false"],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log("Typecheck passed with no emit.");
