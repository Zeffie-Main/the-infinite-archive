import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  buildRefusal,
  builtOutputs,
  freshOrigin,
  installerPath,
  maintenanceRefusal,
  parseInstallLocation,
  shutdownRefusal,
} from "./desktop-install-local.mjs";

test("reads the registered install folder and falls back only when the value is absent", () => {
  assert.equal(parseInstallLocation("    InstallLocation    REG_SZ    C:\\Archive\r\n"), "C:\\Archive");
  assert.equal(
    parseInstallLocation("    InstallLocation    REG_SZ    C:\\My Apps\\The Infinite Archive\r\n"),
    "C:\\My Apps\\The Infinite Archive",
  );
  assert.equal(parseInstallLocation("    ShortcutName    REG_SZ    The Infinite Archive\r\n"), undefined);
  assert.throws(() => parseInstallLocation("    InstallLocation    REG_SZ    \r\n"), /absolute path/u);
  assert.throws(() => parseInstallLocation("    InstallLocation    REG_DWORD    1\r\n"), /REG_SZ value/u);
});

test("the assisted installer keeps its per-user registry identity and shortcut defaults", () => {
  const config = readFileSync(new URL("../apps/desktop/electron-builder.yml", import.meta.url), "utf8");
  for (const setting of [
    "oneClick: false",
    "perMachine: false",
    "allowElevation: false",
    "allowToChangeInstallationDirectory: true",
    "createDesktopShortcut: true",
    "createStartMenuShortcut: true",
    "guid: 1C1E0D3E-E410-4C54-A360-4C4A00745D33",
    "deleteAppDataOnUninstall: false",
    "runAfterFinish: true",
  ]) {
    assert.ok(config.split(/\r?\n/u).includes(`  ${setting}`), setting);
  }
});

test("the NSIS directory guard rejects paths overlapping the app data root", () => {
  const installer = readFileSync(new URL("../apps/desktop/build/installer.nsh", import.meta.url), "utf8");
  const guard = /^Function \.onVerifyInstDir\r?\n([\s\S]*?)^FunctionEnd/mu.exec(installer)?.[1];
  assert.ok(guard, "NSIS directory verification callback");
  assert.ok(guard.includes(String.raw`$LOCALAPPDATA\The Infinite Archive`));
  assert.match(guard, /\bAbort\b/u);
  // The NSIS instruction is empty for a missing folder, so it blocks Next on a first install.
  assert.doesNotMatch(guard, /^\s*GetFullPathName\b/mu);
});

test("uses the absolute installer path from the build receipt", () => {
  const path = resolve("fixture-output", "The-Infinite-Archive-Setup-0.0.0.exe");
  assert.equal(installerPath({ path, version: "0.0.0" }), path);
  for (const receipt of [{}, { path: "The-Infinite-Archive-Setup-0.0.0.exe" }, { path: resolve("other.exe") }]) {
    assert.throws(() => installerPath(receipt), /Invalid installer path/u);
  }
});

test("refuses to close during a catalog update or backup and when status is unknown", () => {
  const idleCatalog = { refresh: { state: "idle" } };
  const idleBackup = { backup: { state: "succeeded" } };
  assert.match(maintenanceRefusal({ refresh: { state: "running" } }, idleBackup), /catalog update is running/u);
  assert.match(maintenanceRefusal(idleCatalog, { backup: { state: "running" } }), /backup is running/u);
  assert.match(maintenanceRefusal(idleCatalog, undefined), /Cannot verify maintenance status/u);
  assert.equal(maintenanceRefusal(idleCatalog, idleBackup), null);
});

test("refuses the install when the app is still running after the wait", () => {
  assert.equal(
    shutdownRefusal(true),
    "The Infinite Archive did not quit. Close it (an unsaved change may be asking to stay open) and rerun.",
  );
  assert.equal(shutdownRefusal(false), null);
});

test("only a live origin written after launch can satisfy startup", () => {
  const origin = "http://127.0.0.1:54321";
  const record = { origin, pid: 123, writtenAt: "2026-12-02T13:00:00.001Z" };
  const startedAt = Date.parse("2026-12-02T13:00:00.000Z");
  const isAlive = (pid) => pid === record.pid;
  assert.equal(freshOrigin(record, startedAt, isAlive), origin);
  assert.equal(freshOrigin(record, startedAt + 1, isAlive), null);
  assert.equal(
    freshOrigin(record, startedAt, () => false),
    null,
  );
  assert.equal(freshOrigin(null, startedAt, isAlive), null);
});

test("refuses a missing or stale web build and accepts one newer than the latest source change", () => {
  const changedAt = 1_796_843_135;
  const stale = "apps/web/dist is older than the latest source change; run `pnpm build` first";
  assert.equal(buildRefusal("apps/web/dist", undefined, changedAt), stale);
  assert.equal(buildRefusal("apps/web/dist", changedAt * 1_000 - 1, changedAt), stale);
  assert.equal(buildRefusal("apps/web/dist", changedAt * 1_000, changedAt), stale);
  assert.equal(buildRefusal("apps/web/dist", changedAt * 1_000 + 1, changedAt), null);
});

test("refuses a missing or stale data build", () => {
  assert.equal(
    buildRefusal("packages/data/dist", undefined, 1),
    "packages/data/dist is older than the latest source change; run `pnpm build` first",
  );
});

test("checks the web, shared, data and desktop build outputs", () => {
  assert.deepEqual(
    builtOutputs.map((entry) => entry.output),
    ["apps/web/dist", "packages/shared/dist", "packages/data/dist", "apps/desktop/dist"],
  );
});
