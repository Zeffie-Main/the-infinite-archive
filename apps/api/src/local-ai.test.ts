import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLocalAi } from "./local-ai.js";
import { createLocalAiSetting } from "./local-ai-setting.js";
import { forkLocalAiWatcher } from "./local-ai-watcher.js";

const card = {
  action: "open_card",
  card: "Opt",
  card2: null,
  topic: null,
  where: null,
  name: null,
  count: null,
  view: null,
};
const ask = { ...card, action: "ask", card: null };
const described = {
  ...card,
  action: "find",
  card: null,
  colors: ["white"],
  types: ["sorcery"],
  maxPrice: "1",
  does: "wipes",
};
const request = { text: "valid", open: null, decks: ['A "quoted" deck'], wishlists: [], binders: [] };
const fakeServer = `
const http = require("node:http");
const args = process.argv.slice(1);
const port = Number(args[args.indexOf("--port") + 1]);
const key = process.env.LLAMA_API_KEY;
if (!/^[a-f0-9]{64}$/.test(key) || args.some(arg => arg.includes(key))) process.exit(1);
let answering = false;
http.createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
  if (req.url === "/health") return res.end("{}");
  if (req.url !== "/v1/chat/completions" || answering) return res.writeHead(400).end();
  answering = true;
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  if (!input.messages[0].content.includes(${JSON.stringify(JSON.stringify(request.decks))})
    || input.chat_template_kwargs.enable_thinking !== false
    || input.max_tokens !== 200 || input.temperature !== 0
    || input.response_format.json_schema.schema.additionalProperties !== false) return res.writeHead(400).end();
  const text = input.messages[1].content;
  if (text === "slow") {
    res.once("close", () => { answering = false; });
    res.flushHeaders();
    return;
  }
  const card = ${JSON.stringify(card)};
  const described = ${JSON.stringify(described)};
  if (text === "artifact removal") {
    const role = "artifact-enchantment-removal";
    if (!JSON.stringify(input.response_format.json_schema.schema.properties.does).includes(role)
      || !input.messages[0].content.includes("destroying or exiling a single artifact or enchantment")) return res.writeHead(400).end();
    answering = false;
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ...described, does: role }) } }] }));
  }
  if (text === "description" || text === "bad description") {
    const fields = input.response_format.json_schema.schema.properties;
    if (!fields.colors || !fields.types || !fields.maxPrice || !fields.minPrice || !fields.does
      || !input.messages[0].content.includes("Find cheap white board wipes")
      || !input.messages[0].content.includes("Find blue creatures with card draw")) return res.writeHead(400).end();
    answering = false;
    const output = text === "description" ? described : { ...described, does: "destroy all" };
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) } }] }));
  }
  const content = text === "invalid json" ? "{" : JSON.stringify(text === "extra field" ? { ...card, extra: true } : card);
  setTimeout(() => {
    answering = false;
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  }, 20);
}).listen(port, "127.0.0.1");
`;

let folder: string;
let service: ReturnType<typeof createLocalAi> | undefined;
const watchers: ChildProcess[] = [];
const settings = () => createLocalAiSetting(join(folder, "local-ai.json"));
const enabled = () => ({ enabled: true, folder, model: null });

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "tia-ai-"));
});

afterEach(async () => {
  await service?.close();
  service = undefined;
  for (const watcher of watchers.splice(0)) {
    if (watcher.exitCode !== null || watcher.signalCode !== null) continue;
    const exit = once(watcher, "exit");
    if (watcher.connected) watcher.disconnect();
    await exit;
  }
  await rm(folder, { recursive: true, force: true });
});

async function addEngine() {
  await mkdir(join(folder, "engine"));
  await writeFile(join(folder, "engine", process.platform === "win32" ? "llama-server.exe" : "llama-server"), "");
}

async function setup(options: { idleMs?: number; answerMs?: number; startMs?: number; script?: string } = {}) {
  await addEngine();
  await mkdir(join(folder, "models"));
  await writeFile(join(folder, "models", "fake.gguf"), "");
  await settings().write(enabled());
  service = createLocalAi(settings(), {
    ...options,
    launch({ args }, key) {
      const watcher = forkLocalAiWatcher(
        {
          file: process.execPath,
          args: ["-e", options.script ?? fakeServer, "--", ...args],
        },
        key,
      );
      watchers.push(watcher);
      return watcher;
    },
  });
  return service;
}

function read(ai: Awaited<ReturnType<typeof setup>>, text = request.text, signal = new AbortController().signal) {
  return ai.read({ ...request, text }, signal);
}

it("recovers missing or damaged settings and reopens the saved settings", async () => {
  const off = { enabled: false, folder: "", model: null };
  expect(await settings().read()).toEqual(off);
  await writeFile(join(folder, "local-ai.json"), "{");
  expect(await settings().read()).toEqual(off);
  await settings().write({ ...enabled(), model: "chosen.gguf" });
  expect(await settings().read()).toEqual({ ...enabled(), model: "chosen.gguf" });
});

it("reports missing paths and discovers only usable model names", async () => {
  const ai = createLocalAi(settings());
  expect(await ai.status()).toMatchObject({ problem: "no-folder", models: [] });
  expect(await ai.configure({ ...enabled(), folder: "//server/share" })).toMatchObject({ problem: "no-folder" });
  expect(await ai.configure({ ...enabled(), folder: "\\\\server\\share" })).toMatchObject({ problem: "no-folder" });
  expect(await ai.configure(enabled())).toMatchObject({ problem: "no-engine" });
  await addEngine();
  expect(await ai.status()).toMatchObject({ problem: "no-model" });
  await mkdir(join(folder, "models"));
  for (const name of ["split-00001-of-00002.gguf", "split-00002-of-00002.gguf", "bad..name.gguf", "other.txt"]) {
    await writeFile(join(folder, "models", name), "");
  }
  expect(await ai.status()).toMatchObject({ problem: null, models: ["split-00001-of-00002.gguf"] });
  expect(await ai.configure({ ...enabled(), model: "bad..name.gguf" })).toMatchObject({ problem: "no-model" });
  await expect(read(ai)).rejects.toMatchObject({ code: "LOCAL_AI_MISSING" });
});

it("starts once, authenticates and serializes two reads, and stops when idle", async () => {
  const ai = await setup({ idleMs: 100 });
  expect(await ai.status()).toMatchObject({ state: "stopped" });
  expect(watchers).toHaveLength(0);
  const first = read(ai);
  const second = read(ai);
  await expect(Promise.all([first, second])).resolves.toEqual([card, card]);
  expect(watchers).toHaveLength(1);
  await waitForExit(watchers[0]!);
  expect(await ai.status()).toMatchObject({ state: "stopped" });
});

async function waitForExit(watcher: ChildProcess) {
  if (watcher.exitCode === null && watcher.signalCode === null) await once(watcher, "exit");
}

it("passes the single artifact or enchantment removal role through the model schema", async () => {
  const ai = await setup();
  await expect(read(ai, "artifact removal")).resolves.toMatchObject({ does: "artifact-enchantment-removal" });
});

it("stops for a setting change and for close, and only starts again on a read", async () => {
  const ai = await setup();
  await expect(read(ai)).resolves.toEqual(card);
  await expect(ai.configure({ ...enabled(), enabled: false })).resolves.toMatchObject({ state: "stopped" });
  expect(watchers[0]!.exitCode).not.toBeNull();
  await expect(read(ai)).rejects.toMatchObject({ code: "LOCAL_AI_OFF" });
  await ai.configure(enabled());
  expect(watchers).toHaveLength(1);
  await expect(read(ai)).resolves.toEqual(card);
  await ai.close();
  expect(watchers[1]!.exitCode).not.toBeNull();
});

it("kills the real child engine when the watcher loses its parent IPC", async () => {
  const watcher = forkLocalAiWatcher({ file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, "test");
  watchers.push(watcher);
  const [pid] = (await once(watcher, "message")) as [number];
  expect(process.kill(pid, 0)).toBe(true);
  try {
    watcher.disconnect();
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            return false;
          }
        },
        { timeout: 1500 },
      )
      .toBe(false);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
});

it("does not retry an early engine exit", async () => {
  const ai = await setup({ script: "process.exit(7)" });
  await expect(read(ai)).rejects.toMatchObject({ code: "LOCAL_AI_FAILED" });
  expect(watchers).toHaveLength(1);
  expect(watchers[0]!.exitCode).toBe(7);
});

it("fails when an answer takes too long", async () => {
  const ai = await setup({ answerMs: 100 });
  await expect(read(ai, "slow")).rejects.toMatchObject({ code: "LOCAL_AI_FAILED" });
  expect(await ai.status()).toMatchObject({ state: "stopped" });
});

it("stops an engine that never becomes ready", async () => {
  const ai = await setup({ script: "setInterval(() => {}, 1000)", startMs: 250 });
  await expect(read(ai)).rejects.toMatchObject({ code: "LOCAL_AI_FAILED" });
  expect(watchers).toHaveLength(1);
  expect(await ai.status()).toMatchObject({ state: "stopped" });
});

it("cancels a read when its client leaves", async () => {
  const ai = await setup({ answerMs: 3_000 });
  await read(ai);
  const client = new AbortController();
  const pending = read(ai, "slow", client.signal);
  const refused = expect(pending).rejects.toMatchObject({ code: "LOCAL_AI_FAILED" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  client.abort();
  await refused;
  expect(await ai.status()).toMatchObject({ state: "ready" });
});

it("reuses the ready engine after a client disconnects and still stops it when idle", async () => {
  const ai = await setup({ idleMs: 500 });
  await expect(read(ai)).resolves.toEqual(card);
  const client = new AbortController();
  const headers = Promise.withResolvers<Response>();
  const fetch = globalThis.fetch;
  const observe = vi.spyOn(globalThis, "fetch").mockImplementationOnce((...args) => {
    const response = fetch(...args);
    void response.then(headers.resolve, headers.reject);
    return response;
  });
  try {
    const canceled = expect(read(ai, "slow", client.signal)).rejects.toMatchObject({ code: "LOCAL_AI_FAILED" });
    await headers.promise;
    client.abort();
    await canceled;
  } finally {
    observe.mockRestore();
  }
  await expect(read(ai)).resolves.toEqual(card);
  expect(watchers).toHaveLength(1);
  await waitForExit(watchers[0]!);
  expect(await ai.status()).toMatchObject({ state: "stopped" });
});

it.each(["invalid json", "extra field"])("returns ask for %s", async (text) => {
  const ai = await setup();
  await expect(read(ai, text)).resolves.toEqual(ask);
});

it("advertises checked find filters and refuses an invented effect", async () => {
  const ai = await setup();
  await expect(read(ai, "description")).resolves.toEqual(described);
  await expect(read(ai, "bad description")).resolves.toEqual(ask);
});
