import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function assertE2ePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 4310 || port === 4311) {
    throw new Error(`Invalid isolated e2e port ${port}; ports 4310/4311 belong to the live app.`);
  }
  return port;
}

export async function pickFreeE2ePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  // shortcut: another process can bind the port after this probe closes; the lane then fails with a generic
  // startup error (EADDRINUSE in its server log). Upgrade to a bind-and-hand-off if that race is ever seen.
  return assertE2ePort(port);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(process.argv[2] === undefined ? await pickFreeE2ePort() : assertE2ePort(Number(process.argv[2])));
}
