import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { openPosixGuard } from "./catalog-file-guard-posix.js";

/** OS sharing exclusions held across hashing, validation and every reused proof. */
export interface CatalogFileGuard {
  readonly identity: string;
  assertHeld(): void;
  close(): void;
}
interface NativeGuardModule {
  open(path: string): CatalogFileGuard;
  lowerThreadPriority(): void;
}
let nativeModule: NativeGuardModule | undefined;

export function openCatalogFileGuard(path: string): CatalogFileGuard {
  if (process.platform === "linux" || process.platform === "darwin") return openPosixGuard(path);
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Guarded production catalog verification requires Windows x64, Linux or macOS");
  }
  nativeModule ??= createRequire(import.meta.url)(
    fileURLToPath(new URL("../dist/native/catalog-file-guard.node", import.meta.url)),
  ) as NativeGuardModule;
  return nativeModule.open(path);
}

/** Called from the background worker, affecting only that native thread. */
export function lowerCatalogVerificationPriority(): void {
  if (process.platform !== "win32" || process.arch !== "x64") return;
  nativeModule ??= createRequire(import.meta.url)(
    fileURLToPath(new URL("../dist/native/catalog-file-guard.node", import.meta.url)),
  ) as NativeGuardModule;
  nativeModule.lowerThreadPriority();
}
