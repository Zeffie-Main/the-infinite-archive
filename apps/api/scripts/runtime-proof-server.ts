// Isolated DESKTOP-01 authored deployment probe, never the normal app launcher.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { buildApp } from "../src/app.js";
import { openProductionApplicationStores, readProductionApplicationHandle } from "../../../packages/data/scripts/catalog-production-application.js";

const [checkpoint, pin, stateDirectory, portText, ...extra] = process.argv.slice(2);
const owner = process.env.MTG_RUNTIME_PROOF_OWNER;
const port = Number(portText);
assert(owner && process.send && checkpoint && pin && stateDirectory && !extra.length, "Owned IPC proof process required");
assert(Number.isSafeInteger(port) && port > 0 && port < 65536 && ![4310, 4311, 4312, 4313, 4314].includes(port), "Isolated proof port required");
const started = performance.now();
const handle = await readProductionApplicationHandle(checkpoint, pin);
const stores = await openProductionApplicationStores(handle);
const validated = performance.now();
let closed = false;
const app = await buildApp({
  catalogReadStore: stores.reader,
  catalogWriteStore: stores.writer,
  catalogMaintenanceStore: stores.runtimeMaintenance,
  backupDirectory: resolve(stateDirectory, "backups"),
  imageCacheDirectory: resolve(stateDirectory, "media"),
  serveWeb: true,
});
app.addHook("onClose", async () => stores.close());
async function shutdown() {
  if (closed) return;
  closed = true;
  await app.close();
  if (process.connected) process.send?.({ owner, status: "closed", memory: process.memoryUsage(), maxRssKiB: process.resourceUsage().maxRSS }, () => { if (process.connected) process.disconnect(); });
}
process.on("message", (message: unknown) => {
  if (typeof message === "object" && message !== null && "owner" in message && message.owner === owner && "action" in message && message.action === "close") void shutdown();
});
process.once("disconnect", () => { void shutdown(); });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void shutdown(); });
try {
  await app.listen({ host: "127.0.0.1", port });
  process.send({ owner, status: "ready", port, validatedMs: validated - started, readyMs: performance.now() - started, memory: process.memoryUsage(), maxRssKiB: process.resourceUsage().maxRSS, runtime: { executable: process.execPath, node: process.version, abi: process.versions.modules, cwd: process.cwd() } });
} catch (error) {
  await app.close();
  throw error;
}
