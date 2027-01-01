// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BackupDestinationDialog } from "./backup-destination.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  delete window.archiveShell;
  vi.unstubAllGlobals();
});

// happy-dom does not open a modal dialog; the test only needs it to mount.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const reviewed = (directory: string) => ({
  reviewId: "2b64c12a-8644-42b1-9644-ebce0485db34",
  directory,
  capacity: {
    availableBytes: "536870912",
    requiredAdditionalBytes: "268443648",
    sourceBytes: 1024,
    estimate: "8x-input-plus-256MiB-not-a-reservation",
    sufficient: true,
  },
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
});

type LocationReply = "same-volume" | "different-volume" | "unknown" | "reject" | "400" | "pending";

// Protects #520: the advisory notice has three outcomes, a failure is unknown,
// and a stalled answer never keeps Confirm disabled.
const cases: { name: string; reply: LocationReply; notice: RegExp | null }[] = [
  {
    name: "same volume shows the same-drive warning",
    reply: "same-volume",
    notice: /same drive as the app/u,
  },
  { name: "a different volume shows no notice", reply: "different-volume", notice: null },
  { name: "an unknown relation warns that it is unknown", reply: "unknown", notice: /could not compare/u },
  { name: "a rejected request warns that it is unknown", reply: "reject", notice: /could not compare/u },
  { name: "a 400 response warns that it is unknown", reply: "400", notice: /could not compare/u },
  { name: "an unanswered request never blocks Confirm", reply: "pending", notice: null },
];

for (const { name, reply, notice } of cases) {
  it(name, async () => {
    let releaseLocation: (() => void) | undefined;
    const fetchMock = vi.fn(async (input: unknown, _options?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/api/system/backup/destination/capability"))
        return Response.json({ persistenceSupported: false });
      if (path.includes("/api/system/backup/destination/location")) {
        if (reply === "pending")
          return new Promise<Response>((done) => {
            releaseLocation = () => done(Response.json({ backupLocation: "same-volume" }));
          });
        if (reply === "reject") throw new Error("The local service is offline");
        if (reply === "400")
          return new Response(JSON.stringify({ error: "Enter an absolute local backup folder" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        return Response.json({ backupLocation: reply });
      }
      if (path.endsWith("/api/system/backup/destination/review")) return Response.json(reviewed("D:\\Archive Backups"));
      throw new Error(`Unexpected request ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const starts: unknown[] = [];
    try {
      await act(async () => {
        root.render(
          <BackupDestinationDialog
            open
            writeToken="token"
            busy={false}
            onStart={async (...args) => {
              starts.push(args);
              return true;
            }}
            onClose={() => {}}
          />,
        );
      });
      const input = container.querySelector<HTMLInputElement>("#backup-destination-path");
      const status = container.querySelector<HTMLElement>("#backup-destination-location-notice");
      if (!input || !status) throw new Error("Folder input or advisory status did not render");
      // The live region is always mounted, even before an answer.
      expect(status.getAttribute("role")).toBe("status");
      await act(async () => {
        // Bypass React's value tracker so the component sees the typed path.
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "D:\\Archive Backups");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const button = (text: string) =>
        [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(text));
      await act(async () => {
        button("Review folder")?.click();
      });
      const confirm = button("Create one-time backup here");
      // The advisory answer is never required to enable Confirm.
      await vi.waitFor(() => expect(confirm?.disabled).toBe(false));
      if (notice) await vi.waitFor(() => expect(status.textContent).toMatch(notice));
      else expect(status.textContent).toBe("");
      expect(input.getAttribute("aria-describedby")).toBe(notice ? "backup-destination-location-notice" : null);
      expect(starts).toHaveLength(0);
      const locationCall = fetchMock.mock.calls.find(([url]) =>
        String(url).includes("/api/system/backup/destination/location"),
      );
      expect(locationCall?.[1]?.method).toBeUndefined();
      expect(String(locationCall?.[0])).toContain("directory=D%3A%5CArchive+Backups");
      if (reply === "same-volume" || reply === "pending") {
        // A started backup clears the folder, so the kept dialog must not reopen with its warning,
        // even when the old folder's drive answer arrives after Confirm.
        await act(async () => confirm?.click());
        await vi.waitFor(() => expect(starts).toHaveLength(1));
        await act(async () => releaseLocation?.());
        expect(status.textContent).toBe("");
        expect(input.getAttribute("aria-describedby")).toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
}

async function renderBrowseDialog() {
  const fetchMock = vi.fn(async (input: unknown) => {
    if (String(input).endsWith("/api/system/backup/destination/capability"))
      return Response.json({ persistenceSupported: false });
    throw new Error(`Unexpected request ${String(input)}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <BackupDestinationDialog open writeToken="token" busy={false} onStart={async () => true} onClose={() => {}} />,
    );
  });
  const input = container.querySelector<HTMLInputElement>("#backup-destination-path");
  if (!input) throw new Error("Folder input did not render");
  const browse = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Browse…");
  return { container, root, input, browse };
}

async function closeDialog(root: ReturnType<typeof createRoot>, container: HTMLElement) {
  await act(async () => root.unmount());
  container.remove();
}

// Protects #132: the desktop shell is optional, and Browse replaces the path
// only with a picked folder while returning focus to the input.
it("hides Browse without the desktop shell and keeps typing", async () => {
  const { container, root, input, browse } = await renderBrowseDialog();
  try {
    expect(browse()).toBeUndefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "D:\\Typed Backups");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("D:\\Typed Backups");
  } finally {
    await closeDialog(root, container);
  }
});

it("fills the path from Browse and returns focus to the field", async () => {
  const pickFolder = vi.fn(async () => "D:\\Archive Backups");
  window.archiveShell = { pickFolder };
  const { container, root, input, browse } = await renderBrowseDialog();
  try {
    const button = browse();
    if (!button) throw new Error("Browse button did not render");
    button.focus();
    await act(async () => button.click());
    await vi.waitFor(() => expect(input.value).toBe("D:\\Archive Backups"));
    expect(pickFolder).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input);
  } finally {
    await closeDialog(root, container);
  }
});

it("leaves the path unchanged when Browse is cancelled", async () => {
  const pickFolder = vi.fn(async () => undefined);
  window.archiveShell = { pickFolder };
  const { container, root, input, browse } = await renderBrowseDialog();
  try {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "E:\\Kept Backups");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const button = browse();
    if (!button) throw new Error("Browse button did not render");
    button.focus();
    await act(async () => button.click());
    await vi.waitFor(() => expect(pickFolder).toHaveBeenCalledOnce());
    expect(input.value).toBe("E:\\Kept Backups");
    expect(document.activeElement).toBe(input);
  } finally {
    await closeDialog(root, container);
  }
});
