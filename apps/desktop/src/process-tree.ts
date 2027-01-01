import { execFile } from "node:child_process";

/**
 * Ends exactly this owned PID and its descendants. Never matches by name, so a
 * foreign process that happens to share the executable is untouched. On Linux the
 * sidecar leads its own process group (see startSidecar), so the group is the tree.
 */
export function stopProcessTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
  });
}
