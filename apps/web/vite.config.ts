import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export function loadViteConfig(env: Record<string, string | undefined> = process.env) {
  const webPort = Number.parseInt(env.MTG_TOOL_WEB_PORT ?? "4311", 10);
  const apiPort = Number.parseInt(env.MTG_TOOL_API_PORT ?? env.MTG_TOOL_PORT ?? "4310", 10);
  return defineConfig({
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version),
    },
    test: {
      setupFiles: ["./src/test-setup.ts"],
    },
    server: {
      host: "127.0.0.1",
      port: Number.isSafeInteger(webPort) && webPort > 0 ? webPort : 4311,
      strictPort: true,
      proxy: {
        "/api": `http://127.0.0.1:${Number.isSafeInteger(apiPort) && apiPort > 0 ? apiPort : 4310}`,
      },
    },
  });
}

export default loadViteConfig();
