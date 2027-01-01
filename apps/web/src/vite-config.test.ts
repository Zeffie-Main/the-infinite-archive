import { describe, expect, it } from "vitest";
import { loadViteConfig } from "../vite.config";

describe("loadViteConfig", () => {
  it("defaults to the loopback development ports", () => {
    const config = loadViteConfig({});
    expect(config.server?.port).toBe(4311);
    expect(config.server?.strictPort).toBe(true);
    expect(config.server?.proxy).toEqual({ "/api": "http://127.0.0.1:4310" });
  });

  it("honors MTG_TOOL_WEB_PORT and MTG_TOOL_API_PORT overrides", () => {
    const config = loadViteConfig({ MTG_TOOL_WEB_PORT: "4321", MTG_TOOL_API_PORT: "4320" });
    expect(config.server?.port).toBe(4321);
    expect(config.server?.proxy).toEqual({ "/api": "http://127.0.0.1:4320" });
  });

  it("falls back to MTG_TOOL_PORT for the proxy target", () => {
    const config = loadViteConfig({ MTG_TOOL_PORT: "4325" });
    expect(config.server?.port).toBe(4311);
    expect(config.server?.proxy).toEqual({ "/api": "http://127.0.0.1:4325" });
  });

  it("rejects non-numeric port values by falling back to defaults", () => {
    const config = loadViteConfig({ MTG_TOOL_WEB_PORT: "abc", MTG_TOOL_API_PORT: "-1" });
    expect(config.server?.port).toBe(4311);
    expect(config.server?.proxy).toEqual({ "/api": "http://127.0.0.1:4310" });
  });
});
