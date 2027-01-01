// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SettingsSection } from "../navigation.js";
import { MaintenanceGear } from "./maintenance-gear.js";
import type { MaintenanceController } from "./useMaintenance.js";

vi.mock("./MaintenanceSection.js", () => ({ MaintenanceSection: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

function idleController(overrides: Partial<MaintenanceController> = {}): MaintenanceController {
  return {
    catalogMaintenance: { active: null, refresh: { state: "idle" } },
    backupMaintenance: { backup: { state: "idle" } },
    mediaMaintenance: { cache: { configured: true }, hydrate: { state: "idle" } },
    rulesMaintenance: { supported: false, active: null, refresh: { state: "idle" } },
    managedStorage: { status: null, availability: "loading", unavailableReason: null, error: null },
    operationNotice: null,
    ...overrides,
  } as MaintenanceController;
}

function Fixture({
  controller,
  browserOnline,
  onOpen,
}: {
  controller: MaintenanceController;
  browserOnline: boolean;
  onOpen: (section?: SettingsSection) => void;
}) {
  const [section, setSection] = useState<SettingsSection | null>(null);
  return (
    <MaintenanceGear
      section={section}
      onOpen={(...args: [section?: SettingsSection]) => {
        onOpen(...args);
        setSection(args[0] ?? "display");
      }}
      onClose={() => setSection(null)}
      controller={controller}
      browserOnline={browserOnline}
      writeToken=""
    />
  );
}

async function renderGear(controller: MaintenanceController, browserOnline = true) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onOpen = vi.fn<(section?: SettingsSection) => void>();
  const render = async (next: MaintenanceController) => {
    await act(async () => {
      root.render(<Fixture controller={next} browserOnline={browserOnline} onOpen={onOpen} />);
    });
  };
  await render(controller);
  return {
    container,
    onOpen,
    render,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function signButton(container: HTMLElement, name: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.getAttribute("aria-label") === name,
  );
  if (!button) throw new Error(`No button named ${name}`);
  return button;
}

it("shows no error sign for an information notice", async () => {
  const { container, cleanup } = await renderGear(
    idleController({
      operationNotice: {
        kind: "info",
        message: "A card data update is already running",
        section: "card-data",
      },
    }),
  );
  try {
    expect(container.querySelector(".maintenance-gear-status--error")).toBeNull();
    expect(container.querySelector("#maintenance-gear-status")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Settings");
  } finally {
    await cleanup();
  }
});

it("turns a request error into a button that opens its settings page", async () => {
  const { container, onOpen, cleanup } = await renderGear(
    idleController({
      operationNotice: {
        kind: "error",
        message: "Card data could not be updated.",
        section: "card-data",
      },
    }),
  );
  try {
    const button = signButton(container, "Attention: open Card updates");
    expect(button.type).toBe("button");
    expect(button.textContent).toBe("Attention");
    const status = document.getElementById("maintenance-gear-status")!;
    expect(status.getAttribute("role")).toBe("status");
    expect(button.contains(status)).toBe(false);
    expect(status.textContent).toBe("Maintenance needs attention: Card data could not be updated.");
    expect(container.querySelector(".maintenance-gear-button")?.getAttribute("aria-describedby")).toBe(
      "maintenance-gear-status",
    );

    await act(async () => button.click());
    expect(onOpen).toHaveBeenCalledWith("card-data");
    const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector(".settings-section-head h3")?.textContent).toBe("Card updates");
  } finally {
    await cleanup();
  }
});

it("opens backups from a failed backup sign, ahead of the notice section", async () => {
  const { container, onOpen, cleanup } = await renderGear(
    idleController({
      backupMaintenance: { backup: { state: "failed" } } as MaintenanceController["backupMaintenance"],
      operationNotice: { kind: "error", message: "Card data could not be updated.", section: "card-data" },
    }),
  );
  try {
    const button = signButton(container, "Failed: open Backups");
    expect(button.textContent).toBe("Failed");
    await act(async () => button.click());
    expect(onOpen).toHaveBeenCalledWith("backups");
    const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    expect(dialog.querySelector(".settings-section-head h3")?.textContent).toBe("Backups");
  } finally {
    await cleanup();
  }
});

it("keeps running and offline signs as plain status text, not buttons", async () => {
  const running = await renderGear(
    idleController({
      catalogMaintenance: {
        active: null,
        refresh: { state: "running" },
      } as MaintenanceController["catalogMaintenance"],
    }),
  );
  try {
    const sign = running.container.querySelector(".maintenance-gear-status")!;
    expect(sign.tagName).toBe("SPAN");
    expect(sign.getAttribute("role")).toBe("status");
    expect(sign.textContent).toContain("Running");
    expect(running.container.querySelectorAll("button[aria-label^='Running']")).toHaveLength(0);
  } finally {
    await running.cleanup();
  }

  const offline = await renderGear(idleController(), false);
  try {
    const sign = offline.container.querySelector(".maintenance-gear-status")!;
    expect(sign.tagName).toBe("SPAN");
    expect(sign.getAttribute("role")).toBe("status");
    expect(sign.textContent).toContain("Offline");
    expect(offline.container.querySelectorAll("button")).toHaveLength(1);
  } finally {
    await offline.cleanup();
  }
});

it("opens Settings without an argument when the error notice has no section", async () => {
  const { container, onOpen, cleanup } = await renderGear(
    idleController({ operationNotice: { kind: "error", message: "Card data could not be updated." } }),
  );
  try {
    const button = signButton(container, "Attention: open Appearance");
    await act(async () => button.click());
    expect(onOpen).toHaveBeenCalledWith();
  } finally {
    await cleanup();
  }
});

it("returns focus to a surviving sign, otherwise to the gear, after Settings closes", async () => {
  const failed = idleController({
    operationNotice: { kind: "error", message: "Card data could not be updated.", section: "card-data" },
  });
  const view = await renderGear(failed);
  try {
    const button = signButton(view.container, "Attention: open Card updates");
    await act(async () => button.click());
    const dialog = document.querySelector<HTMLDialogElement>("#settings-overlay")!;
    expect(dialog.open).toBe(true);
    await act(async () =>
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(button);

    await act(async () => button.click());
    await view.render(idleController());
    expect(document.querySelector(".maintenance-gear-status")).toBeNull();
    await act(async () =>
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
    );
    expect(document.activeElement).toBe(view.container.querySelector(".maintenance-gear-button"));
  } finally {
    await view.cleanup();
  }
});
