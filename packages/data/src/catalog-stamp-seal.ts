import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { posixSeal } from "./catalog-stamp-seal-posix.js";

/** DPAPI authenticates the marker under the current Windows user. Failure never grants a proof. */
interface NativeStampSeal {
  seal(value: string): string;
  unseal(value: string): string;
}
let native: NativeStampSeal | undefined;
function sealModule(): NativeStampSeal {
  if (process.platform === "linux" || process.platform === "darwin") {
    const xdg = process.env.XDG_DATA_HOME;
    const root =
      process.env.MTG_TOOL_DATA_ROOT ??
      (process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", "The Infinite Archive")
        : join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share"), "The Infinite Archive"));
    return (native ??= posixSeal(join(root, "stamp-seal.key")));
  }
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Catalog stamp sealing requires Windows DPAPI, Linux or macOS");
  native ??= createRequire(import.meta.url)(
    fileURLToPath(new URL("../dist/native/catalog-file-guard.node", import.meta.url)),
  ) as NativeStampSeal;
  return native;
}
export const sealCatalogStamp = (value: string) => sealModule().seal(value);
export const unsealCatalogStamp = (value: string) => sealModule().unseal(value);
