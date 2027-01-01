import assert from "node:assert/strict";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";

export const applicationDataFolder = "The Infinite Archive";

// Electron adds these at runtime; a plain Node test process has neither.
const electronProcess = process as NodeJS.Process & { defaultApp?: boolean; resourcesPath?: string };

/**
 * The installed shell owns the per-user data root. An explicit
 * MTG_TOOL_DATA_ROOT wins so tests and recovery runs can isolate it.
 */
export function resolveDataRoot(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const paths = platform === "linux" || platform === "darwin" ? posix : win32;
  const configured = environment.MTG_TOOL_DATA_ROOT;
  if (configured) {
    assert(paths.isAbsolute(configured), `MTG_TOOL_DATA_ROOT must be an absolute path, got "${configured}"`);
    return paths.resolve(configured);
  }
  if (platform === "linux") {
    const share = environment.XDG_DATA_HOME;
    if (share && paths.isAbsolute(share)) return paths.resolve(paths.join(share, applicationDataFolder));
    assert(home && paths.isAbsolute(home), "A home folder is required to choose the application data root");
    return paths.resolve(paths.join(home, ".local", "share", applicationDataFolder));
  }
  if (platform === "darwin") {
    assert(home && paths.isAbsolute(home), "A home folder is required to choose the application data root");
    return paths.resolve(paths.join(home, "Library", "Application Support", applicationDataFolder));
  }
  const localAppData = environment.LOCALAPPDATA;
  assert(
    typeof localAppData === "string" && paths.isAbsolute(localAppData),
    "LOCALAPPDATA is required to choose the application data root",
  );
  return paths.resolve(paths.join(localAppData, applicationDataFolder));
}

/** The selected store the shell will start; #776 adds the first-run fallback. */
export function selectionFile(dataRoot: string, environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.MTG_TOOL_APPLICATION_SELECTION;
  return configured ? resolve(configured) : join(dataRoot, "application-selection.json");
}

/**
 * The staged production bundle. A launch environment can name it explicitly;
 * the installed app reads the #774 bundle unpacked under resources/bundle.
 */
export function bundleRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.MTG_DESKTOP_BUNDLE;
  if (configured) {
    assert(isAbsolute(configured), "MTG_DESKTOP_BUNDLE must name an absolute staged production bundle directory");
    return resolve(configured);
  }
  assert(
    electronProcess.defaultApp !== true,
    "MTG_DESKTOP_BUNDLE must name the staged production bundle directory when the app is not packaged",
  );
  assert(
    typeof electronProcess.resourcesPath === "string" && isAbsolute(electronProcess.resourcesPath),
    "process.resourcesPath is required to locate the installed bundle",
  );
  return resolve(join(electronProcess.resourcesPath, "bundle"));
}
