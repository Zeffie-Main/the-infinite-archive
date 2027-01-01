import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { openCatalogFileGuard, type CatalogFileGuard } from "./catalog-file-guard.js";

const directories: string[] = [], guards: CatalogFileGuard[] = [];
const nativePath = fileURLToPath(new URL("../dist/native/catalog-file-guard.node", import.meta.url));
const fixtureRoot = fileURLToPath(new URL("../../../.local/native-guard-tests/", import.meta.url));
mkdirSync(fixtureRoot, { recursive: true });
function fixture() {
  const directory = mkdtempSync(join(fixtureRoot, "fixture-")); directories.push(directory);
  const path = join(directory, "catalog.cards"); writeFileSync(path, "original");
  return { directory, path };
}
function guard(path: string) { const result = openCatalogFileGuard(path); guards.push(result); return result; }
afterEach(() => {
  for (const handle of guards.splice(0)) handle.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("native Windows catalog file lifetime", () => {
  it("blocks writes, truncation, append, unlink and replacement while ordinary readers work", () => {
    const { path } = fixture(), handle = guard(path), replacement = path + ".replacement";
    writeFileSync(replacement, "replacement");
    expect(handle.identity).toMatch(/^\d+:\d+:\d+$/u);
    handle.assertHeld(); expect(readFileSync(path, "utf8")).toBe("original");
    for (const mutate of [() => writeFileSync(path, "bad"), () => appendFileSync(path, "bad"),
      () => openSync(path, "r+"), () => renameSync(path, path + ".moved"),
      () => renameSync(replacement, path), () => rmSync(path)]) expect(mutate).toThrow();
    handle.assertHeld(); handle.close(); handle.close();
    expect(() => handle.assertHeld()).toThrow(/released/u);
    writeFileSync(path, "allowed"); expect(readFileSync(path, "utf8")).toBe("allowed");
  });
  it("rejects a writer which predates verification", () => {
    const { path } = fixture(), writer = openSync(path, "r+");
    try { expect(() => guard(path)).toThrow(/Cannot guard/u); }
    finally { closeSync(writer); }
    guard(path).assertHeld();
  });
  it("denies parent replacement while permitting unrelated sibling work", () => {
    const { directory, path } = fixture(), handle = guard(path);
    expect(() => renameSync(directory, directory + ".moved")).toThrow();
    const sibling = join(directory, "other"); writeFileSync(sibling, "okay"); rmSync(sibling);
    handle.close(); renameSync(directory, directory + ".moved");
    directories[directories.indexOf(directory)] = directory + ".moved";
  });
  it("rejects hardlinks, directories, relative, alternate-stream and traversal paths", () => {
    const { path, directory } = fixture();
    const link = path + ".link"; linkSync(path, link);
    expect(() => guard(path)).toThrow(/one link/u); rmSync(link);
    for (const bad of [directory, "relative.cards", path + ":stream", join(directory, "sub") + "\\..\\" + "catalog.cards", "\\\\localhost\\C$\\catalog.cards"])
      expect(() => guard(bad)).toThrow();
    guard(path).assertHeld();
  });
  it("rejects a junction in the parent path", () => {
    const { path, directory } = fixture();
    const junctionRoot = mkdtempSync(join(fixtureRoot, "junction-")); directories.push(junctionRoot);
    const junction = join(junctionRoot, "linked");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "New-Item -ItemType Junction -Path $env:MTG_GUARD_LINK -Target $env:MTG_GUARD_TARGET | Out-Null"],
      { windowsHide: true, encoding: "utf8", env: { ...process.env, MTG_GUARD_LINK: junction, MTG_GUARD_TARGET: directory } });
    expect(result.status, result.stderr).toBe(0);
    expect(() => guard(join(junction, path.slice(directory.length + 1)))).toThrow(/plain catalog parent/u);
    rmSync(junction); // Remove the link before recursive fixture cleanup.
  });
  it("enforces sharing against another process even without a readonly ACL", () => {
    const { path } = fixture(); guard(path);
    const result = spawnSync(process.execPath, ["-e", `const fs=require('node:fs');try{fs.writeFileSync(process.argv[1],'bad');process.exit(5)}catch{process.exit(0)}`, path], { windowsHide: true });
    expect(result.status).toBe(0); expect(readFileSync(path, "utf8")).toBe("original");
  });
  it("preserves Unicode paths through read, write refusal and release", () => {
    const { directory } = fixture(), path = join(directory, "catalog-λ.cards");
    writeFileSync(path, "unicode"); const handle = guard(path);
    expect(readFileSync(path, "utf8")).toBe("unicode");
    expect(() => appendFileSync(path, "bad")).toThrow(); handle.assertHeld();
    handle.close(); writeFileSync(path, "released");
  });
  it("keeps Unicode bytes protected during an isolated native deletion probe", () => {
    const { directory } = fixture(), path = join(directory, "delete-λ.cards");
    writeFileSync(path, "unicode"); const handle = guard(path);
    const child = spawnSync(process.execPath, ["-e", "try{require('node:fs').rmSync(process.argv[1]);process.exit(5)}catch{process.exit(0)}", path],
      { windowsHide: true, timeout: 10_000 });
    // Node 24.21.0 may abort with STATUS_STACK_BUFFER_OVERRUN instead of
    // throwing EPERM here. Neither result permits unverified deletion.
    expect([0, 0xc0000409]).toContain(child.status);
    expect(readFileSync(path, "utf8")).toBe("unicode"); handle.assertHeld();
  });
  it("releases all OS exclusions after abrupt process termination", async () => {
    const { path } = fixture();
    const child = spawn(process.execPath, ["-e", `const g=require(process.argv[1]).open(process.argv[2]);process.send('held');setInterval(()=>g.assertHeld(),10000)`, nativePath, path],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    try {
      await Promise.race([once(child, "message"), once(child, "exit").then(([code]) => { throw new Error(`Guard child exited before readiness: ${code}`); })]);
      expect(() => writeFileSync(path, "blocked")).toThrow();
      const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
      writeFileSync(path, "after exit"); expect(readFileSync(path, "utf8")).toBe("after exit");
    } finally { if (child.exitCode === null) child.kill(); }
  });
  it("closes native handles when a worker environment is terminated", async () => {
    const { path } = fixture();
    const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads');const g=require(workerData.native).open(workerData.path);parentPort.postMessage('held');setInterval(()=>g.assertHeld(),10000)`,
      { eval: true, workerData: { native: nativePath, path } });
    try { await once(worker, "message"); expect(() => writeFileSync(path, "blocked")).toThrow(); }
    finally { await worker.terminate(); }
    writeFileSync(path, "after worker");
  });
  it("refuses borrowed methods on non-guard receivers without crashing", () => {
    const handle = guard(fixture().path);
    expect(() => handle.close.call({})).toThrow(/Invalid catalog guard receiver/u);
  });
});
