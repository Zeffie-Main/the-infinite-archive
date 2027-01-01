import { createServer } from "node:net";

/** Reserves port 0 so the OS chooses a free loopback port, then releases it. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (!address || typeof address === "string") reject(new Error("No loopback port was assigned"));
        else resolvePort(address.port);
      });
    });
  });
}
