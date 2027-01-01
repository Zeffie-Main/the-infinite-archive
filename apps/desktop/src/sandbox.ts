import { readFileSync } from "node:fs";

/** Probe files that mean an unprivileged process cannot create the user namespace Chromium's sandbox needs. */
const blockers: ReadonlyArray<[path: string, blockedValue: string]> = [
  ["/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "1"], // Ubuntu 23.10+
  ["/proc/sys/kernel/unprivileged_userns_clone", "0"], // Debian and older Ubuntu
  ["/proc/sys/user/max_user_namespaces", "0"],
];

/**
 * An AppImage cannot carry a root-owned setuid sandbox helper, so where user
 * namespaces are blocked Chromium aborts at start. Only then is its OS sandbox
 * skipped; the window still loads only the app's own loopback origin.
 */
export function userNamespacesBlocked(read: (path: string) => string = (path) => readFileSync(path, "utf8")): boolean {
  return blockers.some(([path, blocked]) => {
    try {
      return read(path).trim() === blocked;
    } catch {
      return false;
    }
  });
}
