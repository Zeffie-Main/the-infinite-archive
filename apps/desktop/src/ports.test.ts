import { createServer } from "node:net";
import { expect, it } from "vitest";
import { freeLoopbackPort } from "./ports.js";

it("returns a free loopback port that can be bound again", async () => {
  const port = await freeLoopbackPort();
  expect(port).toBeGreaterThan(0);
  expect(port).toBeLessThanOrEqual(65_535);
  const server = createServer();
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port }, () => done());
  });
  await new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())));
});
