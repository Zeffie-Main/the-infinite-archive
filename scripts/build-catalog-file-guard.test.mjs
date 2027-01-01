import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ensureGuardInputs } from "./build-catalog-file-guard.mjs";

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryDirectory() {
  const root = await mkdtemp(join(tmpdir(), "mtg-guard-inputs-"));
  roots.push(root);
  return root;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const headersName = "node-v24.21.0-headers.tar.gz";
const headersUrl = `https://nodejs.org/dist/v24.21.0/${headersName}`;
const libUrl = "https://nodejs.org/dist/v24.21.0/win-x64/node.lib";
const headersBytes = Buffer.from("fake headers archive");
const libBytes = Buffer.from("fake node import library");
const pins = {
  [headersName]: sha256(headersBytes),
  "node.lib": sha256(libBytes),
};

function fakeFetch(routes) {
  const requests = [];
  return {
    requests,
    fetchImpl: async (url, init) => {
      assert.equal(init?.signal instanceof AbortSignal, true, "fetch must carry an AbortSignal timeout");
      requests.push(url);
      const route = routes[url];
      if (!route) throw new Error(`unexpected request ${url}`);
      return typeof route === "function" ? route() : route;
    },
  };
}

const bytesResponse = (bytes) => ({ ok: true, status: 200, arrayBuffer: async () => bytes });

test("a valid folder makes no requests", async () => {
  const directory = await temporaryDirectory();
  await writeFile(join(directory, headersName), headersBytes);
  await writeFile(join(directory, "node.lib"), libBytes);
  const { fetchImpl, requests } = fakeFetch({});
  await ensureGuardInputs({ directory, fetchImpl, pins });
  assert.deepEqual(requests, []);
  assert.deepEqual(await readFile(join(directory, headersName)), headersBytes);
  assert.deepEqual(await readFile(join(directory, "node.lib")), libBytes);
});

test("missing files are downloaded from the pinned Node addresses and accepted", async () => {
  const directory = await temporaryDirectory();
  const { fetchImpl, requests } = fakeFetch({
    [headersUrl]: bytesResponse(headersBytes),
    [libUrl]: bytesResponse(libBytes),
  });
  await ensureGuardInputs({ directory, fetchImpl, pins });
  assert.deepEqual(requests, [headersUrl, libUrl]);
  assert.deepEqual((await readdir(directory)).sort(), [headersName, "node.lib"].sort());
  assert.deepEqual(await readFile(join(directory, headersName)), headersBytes);
  assert.deepEqual(await readFile(join(directory, "node.lib")), libBytes);
});

test("a damaged existing file is downloaded again", async () => {
  const directory = await temporaryDirectory();
  await writeFile(join(directory, headersName), "corrupt headers");
  await writeFile(join(directory, "node.lib"), libBytes);
  const { fetchImpl, requests } = fakeFetch({ [headersUrl]: bytesResponse(headersBytes) });
  await ensureGuardInputs({ directory, fetchImpl, pins });
  assert.deepEqual(requests, [headersUrl]);
  assert.deepEqual(await readFile(join(directory, headersName)), headersBytes);
  assert.deepEqual((await readdir(directory)).sort(), [headersName, "node.lib"].sort());
});

test("a wrong hash is refused, leaves no .part file and leaves the old target alone", async () => {
  const directory = await temporaryDirectory();
  const oldTarget = Buffer.from("old damaged target");
  await writeFile(join(directory, headersName), oldTarget);
  await writeFile(join(directory, `${headersName}.part`), "stale partial");
  const { fetchImpl, requests } = fakeFetch({ [headersUrl]: bytesResponse(Buffer.from("damaged download")) });
  await assert.rejects(ensureGuardInputs({ directory, fetchImpl, pins }), (error) => {
    assert.match(error.message, new RegExp(headersName.replaceAll(".", "\\."), "u"));
    assert.match(error.message, new RegExp(pins[headersName], "u"));
    return true;
  });
  assert.deepEqual(requests, [headersUrl]);
  assert.deepEqual(await readFile(join(directory, headersName)), oldTarget);
  assert.deepEqual(await readdir(directory), [headersName]);
});

test("an HTTP error reports the missing input with the status and leaves no .part file", async () => {
  const directory = await temporaryDirectory();
  await writeFile(join(directory, `${headersName}.part`), "stale partial");
  const { fetchImpl, requests } = fakeFetch({
    [headersUrl]: { ok: false, status: 404 },
  });
  await assert.rejects(ensureGuardInputs({ directory, fetchImpl, pins }), (error) => {
    assert.match(error.message, /^Missing official Node build input /u);
    assert.match(error.message, /see native guard runbook/u);
    assert.match(error.message, /HTTP 404/u);
    return true;
  });
  assert.deepEqual(requests, [headersUrl]);
  assert.deepEqual(await readdir(directory), []);
});

test("a network error reports the missing input with the reason and leaves no .part file", async () => {
  const directory = await temporaryDirectory();
  await writeFile(join(directory, `${headersName}.part`), "stale partial");
  const { fetchImpl, requests } = fakeFetch({
    [headersUrl]: () => {
      throw new Error("getaddrinfo ENOTFOUND nodejs.org");
    },
  });
  await assert.rejects(ensureGuardInputs({ directory, fetchImpl, pins }), (error) => {
    assert.match(error.message, /^Missing official Node build input /u);
    assert.match(error.message, /see native guard runbook/u);
    assert.match(error.message, /getaddrinfo ENOTFOUND nodejs\.org/u);
    return true;
  });
  assert.deepEqual(requests, [headersUrl]);
  assert.deepEqual(await readdir(directory), []);
});
