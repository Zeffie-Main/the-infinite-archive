import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { assertE2ePort, pickFreeE2ePort } from "./e2e-port.mjs";

test("isolated e2e ports refuse live ports and invalid explicit values", () => {
  for (const port of [4310, 4311, 0, -1, 65536, 1.5, NaN]) {
    assert.throws(() => assertE2ePort(port), /Invalid isolated e2e port/);
  }
  assert.equal(assertE2ePort(4320), 4320);
});

test("the picker returns a usable loopback port outside the live range", async () => {
  const port = await pickFreeE2ePort();
  assert.notEqual(port, 4310);
  assert.notEqual(port, 4311);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});
