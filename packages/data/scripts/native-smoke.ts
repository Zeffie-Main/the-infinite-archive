import { runNativeDriverSmoke } from "../src/native-smoke.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

runNativeDriverSmoke();
console.log(`PASS: better-sqlite3 native driver and Drizzle round trip on ${process.platform}/${process.arch}.`);
if (process.platform === "win32" && process.arch === "x64") {
  for (const enabled of [true, false]) {
    const child = spawnSync(process.execPath, ["--import", "tsx",
      fileURLToPath(new URL("./catalog-file-lifetime-rehearsal.ts", import.meta.url)),
      ...(enabled ? [] : ["--expect-disabled-uri"])], {
      env: {...process.env, SQLITE_USE_URI: enabled ? "1" : "0"}, windowsHide: true,
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    const report = JSON.parse(child.stdout.trim());
    if (enabled) {
      assert.equal(report.immutableWalIsolation, true);
      assert.equal(report.immutableAttachmentIsolation, true);
      assert.equal(report.coldVerifications, 1);
    } else assert.equal(report.disabledUriRefused, true);
  }
  console.log("PASS: guarded immutable SQLite opens/attachments isolate unverified WAL, reuse proof and refuse disabled URI mode.");
}
