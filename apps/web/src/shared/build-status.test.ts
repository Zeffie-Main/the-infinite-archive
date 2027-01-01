// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildNoticeText, readBuildState } from "./build-status.js";

afterEach(() => vi.unstubAllGlobals());

describe("build status notice", () => {
  it("maps only the two pending states to visible text", () => {
    expect(buildNoticeText("current")).toBeNull();
    expect(buildNoticeText("build-and-restart-pending")).toBe("Build and restart pending");
    expect(buildNoticeText("restart-pending")).toBe("Restart pending");
  });

  it("accepts only the shared strict wire state", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "restart-pending" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await expect(readBuildState()).resolves.toBe("restart-pending");
    expect(fetch).toHaveBeenCalledWith("/api/build-status", { cache: "no-store", signal: undefined });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "stale" }), { status: 200 })),
    );
    await expect(readBuildState()).rejects.toThrow("unexpected response");
  });
});
