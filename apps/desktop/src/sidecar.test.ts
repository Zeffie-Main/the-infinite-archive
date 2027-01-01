import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startSidecar } from "./sidecar.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fakeServer(source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ia-desktop-sidecar-"));
  roots.push(root);
  const file = join(root, "fake.cjs");
  await writeFile(file, source);
  return file;
}

const readyAndDrain = `
const owner = process.env.MTG_RUNTIME_OWNER;
process.send({ format: "archive-owned-runtime-v1", owner, status: "ready", port: Number(process.env.FAKE_PORT), runtime: { node: process.version } });
process.on("message", (message) => { if (message?.action === "close") process.exit(0); });
process.once("disconnect", () => process.exit(0));
setInterval(() => {}, 1000);
`;

it("resolves readiness from the owned IPC message and drains on close", async () => {
  const entry = await fakeServer(readyAndDrain);
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env, FAKE_PORT: "4123" },
    owner: "owner-ready",
    readyTimeoutMs: 5_000,
  });
  await expect(engine.ready).resolves.toMatchObject({ port: 4123, runtime: { node: process.version } });
  const result = await engine.close(5_000);
  expect(result.timedOut).toBe(false);
  expect(result.exit).toMatchObject({ code: 0 });
});

it("reports first-run completion over the owned channel", async () => {
  const entry = await fakeServer(`
const owner = process.env.MTG_RUNTIME_OWNER;
process.send({ format: "archive-owned-runtime-v1", owner, status: "ready", port: Number(process.env.FAKE_PORT) });
setTimeout(() => process.send({ format: "archive-owned-runtime-v1", owner, status: "first-run-complete" }), 10);
process.on("message", (message) => { if (message?.action === "close") process.exit(0); });
process.once("disconnect", () => process.exit(0));
setInterval(() => {}, 1000);
`);
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env, FAKE_PORT: "4124" },
    owner: "owner-first-run",
    readyTimeoutMs: 5_000,
  });
  await expect(engine.ready).resolves.toMatchObject({ port: 4124 });
  await expect(engine.firstRunComplete).resolves.toBeUndefined();
  const result = await engine.close(5_000);
  expect(result.timedOut).toBe(false);
  expect(result.exit).toMatchObject({ code: 0 });
});

it("reports an exit before readiness instead of hanging", async () => {
  const entry = await fakeServer("process.exit(3);\n");
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env },
    owner: "owner-exit",
    readyTimeoutMs: 5_000,
  });
  await expect(engine.ready).rejects.toThrow(/exited before it was ready \(code 3\)/);
  await expect(engine.exited).resolves.toMatchObject({ code: 3 });
});

it("ignores a readiness message with another owner and times out", async () => {
  const entry = await fakeServer(`
process.send({ format: "archive-owned-runtime-v1", owner: "someone-else", status: "ready", port: 1 });
setInterval(() => {}, 1000);
`);
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env },
    owner: "owner-foreign",
    readyTimeoutMs: 50,
  });
  await expect(engine.ready).rejects.toThrow(/did not report ready within 50 ms/);
  const result = await engine.close(100);
  expect(result.timedOut).toBe(true);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}

async function grandchildFrom(file: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const pid = Number.parseInt(await readFile(file, "utf8"), 10);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch {
      // The fixture has not written its child PID yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The fixture never reported its grandchild PID");
}

it("stops only the owned sidecar tree, leaving the other owned server running", async () => {
  const entry = await fakeServer(`
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.FAKE_PID_FILE, String(grandchild.pid));
process.send({ format: "archive-owned-runtime-v1", owner: process.env.MTG_RUNTIME_OWNER, status: "ready", port: Number(process.env.FAKE_PORT) });
setInterval(() => {}, 1000);
`);
  const root = await mkdtemp(join(tmpdir(), "ia-desktop-sidecar-"));
  roots.push(root);
  const pidFile = join(root, "grandchild.pid");
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env, FAKE_PORT: "4125", FAKE_PID_FILE: pidFile },
    owner: "owner-stop",
    readyTimeoutMs: 5_000,
  });
  const survivor = startSidecar({
    executable: process.execPath,
    entry: await fakeServer(readyAndDrain),
    arguments: [],
    environment: { ...process.env, FAKE_PORT: "4126" },
    owner: "owner-survivor",
    readyTimeoutMs: 5_000,
  });
  await Promise.all([engine.ready, survivor.ready]);
  const grandchild = await grandchildFrom(pidFile);
  expect(alive(engine.pid!)).toBe(true);
  expect(alive(grandchild)).toBe(true);

  const result = await engine.stop(5_000);
  expect(result.timedOut).toBe(false);
  await expect(gone(engine.pid!)).resolves.toBe(true);
  await expect(gone(grandchild)).resolves.toBe(true);
  expect(alive(survivor.pid!)).toBe(true);
  await survivor.close(5_000);
});

it("keeps waiting past the slow mark, reports slow once, and still succeeds", async () => {
  const entry = await fakeServer(`
const owner = process.env.MTG_RUNTIME_OWNER;
setTimeout(() => process.send({ format: "archive-owned-runtime-v1", owner, status: "ready", port: 4321 }), 600);
process.on("message", (m) => { if (m?.action === "close") process.exit(0); });
setInterval(() => {}, 1000);
`);
  let slow = 0;
  const engine = startSidecar({
    executable: process.execPath,
    entry,
    arguments: [],
    environment: { ...process.env },
    owner: "owner-slow",
    slowAfterMs: 100,
    onSlow: () => (slow += 1),
  });
  await expect(engine.ready).resolves.toMatchObject({ port: 4321 });
  expect(slow).toBe(1);
  await engine.close(2_000);
});
