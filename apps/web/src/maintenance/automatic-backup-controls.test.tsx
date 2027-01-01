// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AutomaticBackupControls } from "./automatic-backup-controls.js";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  "loads %s, reads the saved setting after a failed response (committed: %s) and persists",
  async (initial, committed) => {
    let enabled = initial;
    let fail = true;
    const calls: string[] = [];
    const fetchMock = vi.fn(async (path: string, options?: RequestInit) => {
      calls.push(path);
      if (path === "/api/system/backup/auto/status")
        return Response.json({ supported: true, enabled, state: "waiting" });
      if (path === "/api/system/backup/auto") {
        expect(options?.method).toBe("POST");
        expect(new Headers(options?.headers).get("x-mtg-tool-write-token")).toBe("authored-token");
        if (!fail || committed) enabled = JSON.parse(String(options?.body)).enabled;
        if (fail) return Response.json({ error: "Authored failure" }, { status: 500 });
        return Response.json({ supported: true, enabled });
      }
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = () => (
      <AutomaticBackupControls active enrolled refreshKey="folder" busy={false} writeToken="authored-token" />
    );
    try {
      await act(async () => root.render(render()));
      const input = container.querySelector("input")!;
      expect(input.checked).toBe(initial);
      await act(async () => input.click());
      const confirmedAfterFailure = committed ? !initial : initial;
      expect(input.checked).toBe(confirmedAfterFailure);
      expect(container.textContent).toContain("Authored failure");
      fail = false;
      await act(async () => input.click());
      expect(input.checked).toBe(!confirmedAfterFailure);
      await act(async () => root.render(null));
      await act(async () => root.render(render()));
      expect(container.querySelector("input")!.checked).toBe(!confirmedAfterFailure);
      expect(calls.every((path) => path.startsWith("/api/system/backup/auto"))).toBe(true);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { supported: false, enabled: false, enrolled: true, disabled: true },
  { supported: true, enabled: false, enrolled: false, disabled: true },
  { supported: true, enabled: true, enrolled: false, disabled: false },
])("honors capability and enrollment: %j", async ({ supported, enabled, enrolled, disabled }) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ supported, enabled, state: "skipped", reason: "Folder unavailable" })),
  );

  const container = document.createElement("div");
  const mounted = createRoot(container);
  try {
    await act(async () =>
      mounted.render(
        <AutomaticBackupControls active enrolled={enrolled} refreshKey="folder" busy={false} writeToken="token" />,
      ),
    );
    expect(container.querySelector("input")!.disabled).toBe(disabled);
    expect(container.querySelector("input")!.checked).toBe(enabled);
  } finally {
    await act(async () => mounted.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the confirmed setting during a pending write and blocks duplicate requests", async () => {
  let finish!: (response: Response) => void;
  let writes = 0;
  let enabled = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.endsWith("/status")) return Response.json({ supported: true, enabled, state: "idle" });
      writes++;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <AutomaticBackupControls active enrolled={false} refreshKey="missing-folder" busy={false} writeToken="token" />,
      ),
    );
    const input = container.querySelector("input")!;
    await act(async () => input.click());
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    await act(async () => input.click());
    expect(writes).toBe(1);
    enabled = false;
    await act(async () => finish(Response.json({ supported: true, enabled })));
    expect(input.checked).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

// Protects #1932: a managed folder nobody enrolled had no way to turn automatic backups on.
it.each([true, false])("enrolls the saved folder before turning on (accepted: %s)", async (accepted) => {
  let enabled = false;
  const steps: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options?: RequestInit) => {
      if (path.endsWith("/status"))
        return Response.json({ supported: true, enabled, state: "waiting", reason: "No backup folder is enrolled." });
      steps.push(`auto ${String(options?.body)}`);
      enabled = true;
      return Response.json({ supported: true, enabled });
    }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  const onEnroll = async () => {
    steps.push("enroll");
    return accepted;
  };
  try {
    await act(async () =>
      root.render(
        <AutomaticBackupControls
          active
          enrolled={false}
          refreshKey="folder"
          busy={false}
          writeToken="token"
          onEnroll={onEnroll}
          enrollError={accepted ? null : "D:\\Backups is missing."}
        />,
      ),
    );
    const input = container.querySelector("input")!;
    expect(input.disabled).toBe(false);
    expect(container.textContent).toContain("permanently deletes the previous one");
    expect(container.textContent).not.toContain("No backup folder is enrolled.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => input.click());
    expect(input.checked).toBe(accepted);
    expect(steps).toEqual(accepted ? ["enroll", 'auto {"enabled":true}'] : ["enroll"]);
    expect(container.querySelector('[role="alert"]')?.textContent ?? null).toBe(
      accepted ? null : "Not turned on: D:\\Backups is missing.",
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
