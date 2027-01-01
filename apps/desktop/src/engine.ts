import { join, resolve } from "node:path";
import { sidecarArguments, type ApplicationSelection } from "./selection.js";

export interface EngineLaunch {
  entry: string;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
}

export interface EngineLaunchOptions {
  selection: ApplicationSelection | undefined;
  bundle: string;
  dataRoot: string;
  environment: NodeJS.ProcessEnv;
  port: number;
  /** The version record was older or absent, so a pending migration needs its backup. */
  upgrade?: boolean;
}

/**
 * The first-run server is the ordinary compiled API entry; it serves the legacy
 * store read-only and creates the selection after the download. The selected
 * launch keeps its explicit checkpoint/pin argument contract.
 */
export function planEngineLaunch(options: EngineLaunchOptions): EngineLaunch {
  const environment = {
    ...options.environment,
    MTG_TOOL_DATA_ROOT: options.environment.MTG_TOOL_DATA_ROOT ?? options.dataRoot,
    SQLITE_USE_URI: "1",
    ...(options.upgrade ? { MTG_TOOL_UPGRADE: "1" } : {}),
  };
  if (options.selection) {
    return {
      entry: join(options.bundle, "apps", "api", "scripts", "catalog-production-server.js"),
      arguments: sidecarArguments(options.selection, options.port),
      environment,
    };
  }
  return {
    entry: join(options.bundle, "apps", "api", "src", "index.js"),
    arguments: [],
    environment: {
      ...environment,
      MTG_TOOL_FIRST_RUN: "1",
      MTG_TOOL_PORT: String(options.port),
      // The installer ships its prebuilt card data beside the bundle (#901).
      MTG_TOOL_BUNDLED_CATALOG:
        options.environment.MTG_TOOL_BUNDLED_CATALOG ?? resolve(options.bundle, "..", "catalog-bundle"),
    },
  };
}

export interface FirstRunRestart {
  drain: () => Promise<{ timedOut: boolean; exit?: { code: number | null } }>;
  readSelection: () => Promise<ApplicationSelection>;
  startSelected: (selection: ApplicationSelection) => Promise<{ origin: string }>;
  reload: (url: string) => Promise<unknown>;
}

/** One deliberate restart after the selection exists: drain, re-read, start, reload. */
export async function restartOntoSelection(restart: FirstRunRestart): Promise<void> {
  const drained = await restart.drain();
  if (drained.timedOut || drained.exit?.code !== 0) {
    throw new Error(`The first-run server did not stop cleanly (exit ${drained.exit?.code ?? "unknown"}).`);
  }
  const selection = await restart.readSelection();
  const { origin } = await restart.startSelected(selection);
  await restart.reload(`${origin}/`);
}
