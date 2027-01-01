import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Authored, fixture-only proof of the Close completely path. It needs the
// desktop build (`pnpm build`) but no staged bundle, catalog or live app.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { closeChoice, decideClose, forcedStopConfirmed } = require(resolve(root, "apps/desktop/dist/close-choice.js"));
const { startSidecar } = require(resolve(root, "apps/desktop/dist/sidecar.js"));
const state = await mkdtemp(join(tmpdir(), "ia-close-interruption-"));
const fixture = join(state, "fixture.cjs");
let foreign;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const readPids = async (file) => {
  const [rootPid, jobPid] = (await readFile(file, "utf8")).trim().split(/\s+/).map(Number);
  return { rootPid, jobPid };
};

async function startFixture(name, port, admission) {
  const pids = join(state, `${name}.pids`);
  const engine = startSidecar({
    executable: process.execPath,
    entry: fixture,
    arguments: [],
    environment: {
      ...process.env,
      MTG_RUNTIME_OWNER: name,
      FIXTURE_PORT: String(port),
      FIXTURE_PIDS: pids,
      ...(admission ? { FIXTURE_ADMISSION: admission } : {}),
    },
    owner: name,
    readyTimeoutMs: 10_000,
  });
  await engine.ready;
  await until(async () => alive(engine.pid), "the fixture root");
  const owned = await readPids(pids);
  return { engine, owned };
}

try {
  await writeFile(
    fixture,
    `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const job = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.FIXTURE_PIDS, process.pid + " " + job.pid);
if (process.env.FIXTURE_ADMISSION) writeFileSync(process.env.FIXTURE_ADMISSION, "admitted");
process.send({ format: "archive-owned-runtime-v1", owner: process.env.MTG_RUNTIME_OWNER, status: "ready", port: Number(process.env.FIXTURE_PORT) });
process.on("message", (message) => { if (message?.action === "close") process.exit(0); });
process.once("disconnect", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    "utf8",
  );

  // A maintenance job is running and the close decision asks instead of draining.
  const running = { kind: "backup", progress: "copying" };
  if (decideClose(running) !== "ask" || decideClose(null) !== "drain") throw new Error("close decision is wrong");
  if (closeChoice(0) !== "keep-working" || closeChoice(1) !== "close-completely" || closeChoice(2) !== "cancel")
    throw new Error("dialog choice mapping is wrong");
  if (!forcedStopConfirmed(0) || forcedStopConfirmed(1)) throw new Error("second confirmation is wrong");

  // An unrelated process the app never started must survive the tree stop.
  foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await until(() => alive(foreign.pid), "the foreign fixture");

  const first = await startFixture("owner-close", 4590);
  const interruptedPids = [first.owned.rootPid, first.owned.jobPid];
  if (interruptedPids.some((pid) => !alive(pid))) throw new Error("the fixture job tree did not start");

  // Exactly what Close completely calls after its second confirmation.
  const stopped = await first.engine.stop(10_000);
  if (stopped.timedOut) throw new Error("the owned tree did not stop in time");
  await until(() => interruptedPids.every((pid) => !alive(pid)), "zero owned PIDs");
  if (!alive(foreign.pid)) throw new Error("a foreign process was touched");
  const foreignAlive = alive(foreign.pid);

  // The next start is a fresh owned runtime; fixture admission writes its marker.
  const admission = join(state, "admission.txt");
  const second = await startFixture("owner-restart", 4591, admission);
  await until(async () => (await readFile(admission, "utf8")) === "admitted", "the next-start admission marker");
  if (second.owned.rootPid === first.owned.rootPid) throw new Error("the next start reused the stopped PID");
  await second.engine.stop(10_000);
  await until(() => !alive(second.owned.rootPid) && !alive(second.owned.jobPid), "the restarted fixture to stop");

  console.log(
    JSON.stringify(
      {
        format: "archive-close-interruption-v1",
        decision: "ask",
        choice: "close-completely",
        interruptedPids,
        zeroOwnedPids: true,
        foreignPid: foreign.pid,
        foreignAlive,
        nextStartAdmitted: true,
        nextRootPid: second.owned.rootPid,
        note: "Fixture process tree only; Electron dialogs, tray restore and real store recovery are covered by unit tests/manual acceptance.",
      },
      null,
      2,
    ),
  );
} finally {
  if (foreign?.pid) {
    try {
      process.kill(foreign.pid);
    } catch {
      // Already gone.
    }
  }
  await rm(state, { recursive: true, force: true });
}
