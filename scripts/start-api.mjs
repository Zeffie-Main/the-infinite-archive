import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readApplicationSelection, selectedServerArguments } from "./application-selection.mjs";

/**
 * The launch decision. A selection always wins; only an absent selection with
 * no explicit database path enters first run, which serves the legacy store
 * read-only and creates the current store after its first completed download.
 */
export async function planLaunch({ repoRoot, environment = process.env, port, development = false }) {
  const selection = await readApplicationSelection(repoRoot, environment);
  const firstRun = !selection && !environment.MTG_TOOL_DATABASE_PATH;
  const loader = pathToFileURL(join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
  const argumentsForServer = selection
    ? development
      ? [
          join(repoRoot, "apps", "api", "node_modules", "tsx", "dist", "cli.mjs"),
          "watch",
          ...selectedServerArguments(repoRoot, selection, port),
        ]
      : ["--import", loader, ...selectedServerArguments(repoRoot, selection, port)]
    : development
      ? [
          join(repoRoot, "apps", "api", "node_modules", "tsx", "dist", "cli.mjs"),
          "watch",
          join(repoRoot, "apps", "api", "src", "index.ts"),
        ]
      : [join(repoRoot, "apps", "api", "dist", "index.js")];
  return {
    selection,
    firstRun,
    argumentsForServer,
    environment: {
      ...environment,
      ...(selection ? { SQLITE_USE_URI: "1", MTG_TOOL_SELECTED_PRODUCTION: development ? "0" : "1" } : {}),
      ...(firstRun ? { MTG_TOOL_FIRST_RUN: "1" } : {}),
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const development = process.argv.includes("--dev");
  const port = /^\d+$/u.test(process.env.MTG_TOOL_PORT ?? "4310") ? Number(process.env.MTG_TOOL_PORT ?? "4310") : 0;
  if (port < 1 || port > 65_535) {
    console.error(`MTG_TOOL_PORT must be an integer from 1 to 65535, got "${process.env.MTG_TOOL_PORT}"`);
    process.exit(1);
  }
  const plan = await planLaunch({ repoRoot, port, development });
  const child = spawn(process.execPath, plan.argumentsForServer, {
    cwd: repoRoot,
    stdio: "inherit",
    env: plan.environment,
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
