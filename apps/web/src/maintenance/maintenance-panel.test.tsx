// @vitest-environment happy-dom
import {
  type CommanderFactsStatusResponse,
  type PictureSelection,
  catalogStatusResponseSchema,
  commanderFactsStatusResponseSchema,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SettingsSection } from "../navigation.js";
import { formatDateTime } from "../shared/formatting.js";
import type { BackupMaintenance, CatalogMaintenance, MediaMaintenance } from "../shared/types.js";
import { MaintenancePanel } from "./MaintenancePanel.js";
import {
  type MaintenanceStatusFailures,
  type ManagedEnrollmentMaintenance,
  type ManagedStorageMaintenance,
  type PictureRemoval,
  NO_MAINTENANCE_STATUS_FAILURES,
} from "./useMaintenance.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

const verifiedBackup: BackupMaintenance = {
  backup: {
    state: "succeeded",
    completedAt: "2026-10-25T10:30:00.000Z",
    fileName: "mtg-tool-2026-10-25.sqlite",
    destinationDirectory: "D:\\Archive Backups",
  },
};

const runningBackup: BackupMaintenance = {
  backup: {
    state: "running",
    startedAt: "2026-10-25T10:31:00.000Z",
    fileName: "mtg-tool-2026-10-25.bundle",
    destinationDirectory: "D:\\Archive Backups",
  },
};

const activeCatalog: CatalogMaintenance = catalogStatusResponseSchema.parse({
  active: {
    snapshotId: "11111111-1111-4111-8111-111111111111",
    provider: "scryfall",
    feed: "default",
    providerUpdatedAt: "2026-10-25T10:30:00.000Z",
    retrievedAt: "2026-10-25T10:30:00.000Z",
    contentSha256: "a".repeat(64),
  },
  refresh: { state: "idle" },
});

function activeCatalogAt(retrievedAt: string, providerUpdatedAt: string | null = retrievedAt): CatalogMaintenance {
  return catalogStatusResponseSchema.parse({
    active: {
      snapshotId: "11111111-1111-4111-8111-111111111111",
      provider: "scryfall",
      feed: "all_cards",
      providerUpdatedAt,
      retrievedAt,
      contentSha256: "a".repeat(64),
    },
    refresh: { state: "idle" },
  });
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60_000).toISOString();
}

function catalogWithRefresh(refresh: Record<string, unknown>): CatalogMaintenance {
  return catalogStatusResponseSchema.parse({
    active: {
      snapshotId: "11111111-1111-4111-8111-111111111111",
      provider: "scryfall",
      feed: "all_cards",
      providerUpdatedAt: "2026-10-25T10:30:00.000Z",
      retrievedAt: "2026-10-25T10:30:00.000Z",
      contentSha256: "a".repeat(64),
    },
    refresh,
  });
}

const managedStorage: ManagedStorageMaintenance = {
  status: null,
  availability: "loading",
  unavailableReason: null,
  error: null,
};

const managedEnrollment: ManagedEnrollmentMaintenance = {
  status: null,
  availability: "loading",
  error: null,
};

type PanelOptions = {
  view?: SettingsSection;
  catalogMaintenance?: CatalogMaintenance | null;
  backupMaintenance?: BackupMaintenance | null;
  mediaMaintenance?: MediaMaintenance | null;
  rulesMaintenance?: CommanderFactsStatusResponse | null;
  statusFailures?: MaintenanceStatusFailures;
  statusLoaded?: boolean;
  catalogCheckPending?: boolean;
  writeToken?: string;
  managedEnrollment?: ManagedEnrollmentMaintenance;
  onStartRulesRefresh?: () => Promise<void>;
  onRemoveMediaPictures?: (selection: PictureSelection) => Promise<PictureRemoval>;
};

function panelElement({
  view = "backups",
  catalogMaintenance = null,
  backupMaintenance = null,
  mediaMaintenance = null,
  rulesMaintenance = null,
  statusFailures = NO_MAINTENANCE_STATUS_FAILURES,
  statusLoaded = true,
  catalogCheckPending = false,
  writeToken = "",
  managedEnrollment: enrollment = managedEnrollment,
  onStartRulesRefresh,
  onRemoveMediaPictures = async () => ({ removed: 0, bytes: 0, kept: 0 }),
}: PanelOptions = {}) {
  return (
    <MaintenancePanel
      operationMessage=""
      catalogMaintenance={catalogMaintenance}
      rulesMaintenance={rulesMaintenance}
      onStartRulesRefresh={onStartRulesRefresh}
      backupMaintenance={backupMaintenance}
      mediaMaintenance={mediaMaintenance}
      statusFailures={statusFailures}
      statusLoaded={statusLoaded}
      managedStorage={managedStorage}
      managedStorageStartPending={false}
      managedStorageCancelPending={false}
      managedEnrollment={enrollment}
      managedEnrollmentPending={false}
      writeToken={writeToken}
      browserOnline
      collectionActiveSnapshotId={null}
      onStartRefresh={async () => {}}
      onCancelRefresh={async () => {}}
      catalogCheckPending={catalogCheckPending}
      onCheckCatalog={async () => {}}
      onStartBackup={async () => true}
      onStartMediaHydration={async () => {}}
      onCancelMediaHydration={async () => {}}
      onRemoveMediaPictures={onRemoveMediaPictures}
      onStartStorageObservation={async () => {}}
      onCancelStorageObservation={async () => {}}
      onRefreshStorageStatus={async () => {}}
      onEnrollManagedReplacement={async () => true}
      onUnenrollManagedReplacement={async () => true}
      onRefreshEnrollmentStatus={async () => {}}
      view={view}
    />
  );
}

function renderPanel(options: PanelOptions = {}): string {
  // React separates adjacent text nodes with comment markers; the copy is what
  // matters here, not that markup detail.
  return renderToString(panelElement(options)).replace(/<!--.*?-->/g, "");
}

describe("maintenance status failures", () => {
  it("shows a neutral loading state before the first read settles", () => {
    const html = renderPanel({ view: "card-data", statusLoaded: false });
    expect(html).toContain("Checking your card list…");
    expect(html).not.toContain("No card list is installed.");
  });

  it("marks a section whose first read failed as unknown, not as no data", () => {
    const html = renderPanel({
      view: "card-data",
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, catalog: "unknown" },
    });
    expect(html).toContain("Card update status is unknown");
    expect(html).not.toContain("No card list is installed.");
  });

  it("keeps a retained catalog value and says it was not refreshed", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: activeCatalog,
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, catalog: "stale" },
    });
    expect(html).toContain(
      `<time dateTime="2026-10-25T10:30:00.000Z">${formatDateTime("2026-10-25T10:30:00.000Z")}</time>`,
    );
    expect(html).toContain("Card update status could not be refreshed. Showing the last value read.");
  });

  it("does not claim rules data is absent when its status could not be read", () => {
    const html = renderPanel({
      view: "rules",
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, rules: "unknown" },
    });
    expect(html).toContain("Rules-data status could not be read. It is unknown.");
    expect(html).not.toContain("No separate saved copy of the rules data is installed.");
  });

  it("shows a failed card update reason outside the closed Details block", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({
        state: "failed",
        startedAt: hoursAgo(1),
        completedAt: hoursAgo(1),
        error: "The provider refused the download.",
      }),
    });
    const detailsStart = html.indexOf("<details");
    expect(detailsStart).toBeGreaterThan(0);
    expect(html).not.toContain("<details open");
    expect(html.slice(0, detailsStart)).toContain("Update failed: The provider refused the download.");
  });

  it("disables Save pictures with its visible reason tied by aria-describedby", () => {
    const html = renderPanel({
      view: "collection-images",
      writeToken: "token",
      mediaMaintenance: { cache: { configured: true }, hydrate: { state: "idle" } } as MediaMaintenance,
    });
    expect(html).toMatch(
      /<button[^>]*aria-describedby="save-pictures-reason"[^>]*disabled=""[^>]*>Save pictures<\/button>/,
    );
    expect(html).toContain('<p id="save-pictures-reason" class="why">Choose a binder first.</p>');
  });

  it("never claims the cards are up to date when the status is unknown or absent", () => {
    const unknown = renderPanel({
      view: "card-data",
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, catalog: "unknown" },
    });
    expect(unknown).not.toContain("Your cards are up to date");
    const missing = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogStatusResponseSchema.parse({ active: null, refresh: { state: "idle" } }),
    });
    expect(missing).not.toContain("Your cards are up to date");
    const rules = renderPanel({
      view: "rules",
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, rules: "unknown" },
    });
    expect(rules).not.toContain("Rules are up to date");
  });

  it("strips one trailing punctuation from the rules-data failure before its full stop", () => {
    const html = renderPanel({
      view: "rules",
      writeToken: "token",
      rulesMaintenance: commanderFactsStatusResponseSchema.parse({
        supported: true,
        active: null,
        refresh: { state: "failed", error: "The provider refused the rules download." },
      }),
    });
    expect(html).toContain("Refresh failed: The provider refused the rules download. Saved facts remain active.");
    expect(html).not.toContain("download..");
  });

  it("sends one rules-data refresh request when clicked twice while the first is in flight", async () => {
    let resolve!: () => void;
    const onStartRulesRefresh = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          panelElement({
            view: "rules",
            writeToken: "token",
            onStartRulesRefresh,
            rulesMaintenance: commanderFactsStatusResponseSchema.parse({
              supported: true,
              active: null,
              refresh: { state: "idle" },
            }),
          }),
        );
      });
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Refresh rules data",
      )!;
      await act(async () => {
        button.click();
        button.click();
      });
      expect(onStartRulesRefresh).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolve();
        await Promise.resolve();
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("opens the Rule book from Commander rules", async () => {
    window.history.replaceState(null, "", "/#settings/rules");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(panelElement({ view: "rules", writeToken: "token" }));
      });
      const row = container.querySelector<HTMLElement>("#rule-book-heading")?.closest(".settings-row");
      expect(row?.querySelector(".settings-row__title")?.textContent).toBe("Rule book");
      const open = [...row!.querySelectorAll("button")].find((candidate) => candidate.textContent === "Open");
      expect(open).toBeTruthy();
      await act(async () => open!.click());
      expect(window.location.hash).toBe("#rule-book");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("maintenance source freshness", () => {
  it("shows a current catalog with its source, retrieval time, and next action", () => {
    const retrievedAt = hoursAgo(1);
    const providerUpdatedAt = hoursAgo(2);
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: activeCatalogAt(retrievedAt, providerUpdatedAt),
    });
    expect(html).toContain("Your cards are up to date");
    expect(html).toContain('data-source-freshness="current"');
    expect(html).toContain(`<time dateTime="${retrievedAt}">${formatDateTime(retrievedAt)}</time>`);
    const detailsStart = html.indexOf("<details");
    expect(html.slice(0, detailsStart)).not.toContain("Scryfall");
    expect(html.slice(0, detailsStart)).not.toContain("Next:");
    expect(html.slice(detailsStart)).toContain(`Scryfall (all_cards), list of ${formatDateTime(providerUpdatedAt)}`);
    expect(html.slice(detailsStart)).toContain("<dd>No action needed.</dd>");
  });

  it("marks a catalog past the design's 24-hour budget stale", () => {
    const retrievedAt = hoursAgo(25);
    const html = renderPanel({ view: "card-data", catalogMaintenance: activeCatalogAt(retrievedAt) });
    expect(html).toContain("Your cards are out of date");
    expect(html).toContain('data-source-freshness="stale"');
    expect(html).toContain(`<time dateTime="${retrievedAt}">${formatDateTime(retrievedAt)}</time>`);
    expect(html).toContain("Update now when convenient.");
    expect(html).not.toContain("Your cards are up to date");
  });

  it("keeps a missing provider date explicit instead of inventing one", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: activeCatalogAt(hoursAgo(1), null),
    });
    expect(html).toContain("Your cards are up to date");
    expect(html).toContain('data-source-freshness="current"');
    expect(html).toContain("list of date unknown");
  });

  it("shows a never-downloaded catalog as unknown, never as current", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogStatusResponseSchema.parse({ active: null, refresh: { state: "idle" } }),
    });
    expect(html).not.toContain("data-source-status");
    expect(html).toContain("No card list is installed.");
    expect(html).not.toContain("Your cards are up to date");
  });

  it("shows a failed last attempt as blocked with its plain message", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogStatusResponseSchema.parse({
        active: null,
        refresh: {
          state: "failed",
          startedAt: hoursAgo(1),
          completedAt: hoursAgo(1),
          error: "The provider refused the download.",
        },
      }),
    });
    expect(html).toContain('data-source-freshness="blocked"');
    expect(html).toContain("No card list is installed.");
    expect(html).toContain("Update failed: The provider refused the download. No new card list was installed.");
    expect(html).not.toContain("Your cards are up to date");
  });

  it("reads freshness from the status already loaded, with no new request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      renderPanel({ view: "card-data", catalogMaintenance: activeCatalogAt(hoursAgo(1)) });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("card-data update check", () => {
  function button(html: string, label: string): string {
    const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
    expect(match, `${label} button`).not.toBeNull();
    return match![0];
  }

  function catalogWithCheck(check: { result: "current" | "update-available" | "unknown"; message: string }) {
    return catalogStatusResponseSchema.parse({
      active: {
        snapshotId: "11111111-1111-4111-8111-111111111111",
        provider: "scryfall",
        feed: "all_cards",
        providerUpdatedAt: hoursAgo(2),
        retrievedAt: hoursAgo(1),
        contentSha256: "a".repeat(64),
      },
      check: { ...check, checkedAt: "2026-10-25T10:30:00.000Z" },
      refresh: { state: "idle" },
    });
  }

  it("offers Check for updates beside Update now, keyboard reachable when the service is writable", () => {
    const html = renderPanel({ view: "card-data", catalogMaintenance: activeCatalog, writeToken: "token" });
    expect(button(html, "Check for updates")).not.toContain("disabled");
    expect(button(html, "Update now")).not.toContain("disabled");
    expect(html.indexOf(button(html, "Check for updates"))).toBeLessThan(html.indexOf(button(html, "Update now")));
  });

  it("disables Check for updates while a check runs and announces the check in a status region", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: activeCatalog,
      writeToken: "token",
      catalogCheckPending: true,
    });
    expect(button(html, "Checking…")).toContain("disabled");
    const status = html.match(/<small[^>]*role="status"[^>]*data-catalog-check="checking"[^>]*>/)?.[0];
    expect(status, "a role=status element carries the running check").toBeDefined();
    expect(html).toContain("Checking for a newer card list…");
    expect(html).toMatch(/<button[^>]*aria-describedby="card-check-status"[^>]*disabled=""[^>]*>Checking…<\/button>/);
    expect(html).not.toContain("Checking for a new card list now.");
  });

  it("announces a current result beside the freshness it is compared with", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithCheck({ result: "current", message: "The card list is current." }),
      writeToken: "token",
    });
    expect(html).toContain('data-catalog-check="current"');
    expect(html).toContain(`Checked ${formatDateTime("2026-10-25T10:30:00.000Z")}. The card list is current.`);
    expect(html).toContain("Your cards are up to date");
  });

  it("says the existing Update now is the next step when a newer list is available", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithCheck({
        result: "update-available",
        message: "A newer card list is available. Refresh full card and price data to install it.",
      }),
      writeToken: "token",
    });
    expect(html).toContain('data-catalog-check="update-available"');
    expect(html).toContain("A newer card list is available. Refresh full card and price data to install it.");
    expect(html).toContain('data-source-freshness="stale"');
    expect(html).toContain("Your cards are out of date");
    expect(html).toContain("Update now when convenient.");
  });

  it("reports an unknown check without turning it into a current card list", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithCheck({
        result: "unknown",
        message: "The card data source could not be reached, so the update check is unknown.",
      }),
      writeToken: "token",
    });
    expect(html).toContain('data-catalog-check="unknown"');
    expect(html).toContain("The card data source could not be reached, so the update check is unknown.");
    expect(html).not.toContain("The card list is current.");
  });

  it("shows one shared reason for both card update buttons and ties both to it", () => {
    const html = renderPanel({ view: "card-data", catalogMaintenance: activeCatalog, writeToken: "" });
    const reason = "This screen cannot make changes right now.";
    const row = html.slice(html.indexOf('id="card-updates-heading"'), html.indexOf('id="auto-refresh-heading"'));
    expect(row.split(reason).length - 1).toBe(1);
    expect(row).toMatch(
      /<button[^>]*aria-describedby="card-update-reason"[^>]*disabled=""[^>]*>Check for updates<\/button>/,
    );
    expect(row).toMatch(/<button[^>]*aria-describedby="card-update-reason"[^>]*disabled=""[^>]*>Update now<\/button>/);
    expect(row).toContain(`<p id="card-update-reason" class="why">${reason}</p>`);
  });

  it.each([
    [
      () => Response.json({ state: "failed", completedAt: null, error: "Catalog hash mismatch." }),
      "The card database check found a problem. See Details below.",
    ],
    [
      () => Response.json({ error: "Unavailable" }, { status: 503 }),
      "The result of the card database check could not be read. See Details below.",
    ],
  ])("shows a failed or unreadable card database check in the panel and opens Details", async (respond, message) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const path = String(input);
        if (path === "/api/catalog/auto-refresh") return Response.json({ supported: true, enabled: true });
        if (path === "/api/catalog/verification") return respond();
        throw new Error(`Unexpected request ${path}`);
      }),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(panelElement({ view: "card-data", catalogMaintenance: activeCatalog, writeToken: "token" }));
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain(message);
      });
      const row = container.querySelector("#card-database-check-problem-heading")?.closest(".settings-row");
      expect(row?.querySelector(".safety-error")?.textContent).toBe(message);
      expect(container.querySelector("details")?.open).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });
});

describe("deck builder data status", () => {
  it("says card data is ready while the deck builder data updates", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({
        state: "running",
        startedAt: "2026-12-22T12:00:00.000Z",
        deckData: { state: "running" },
      }),
    });
    expect(html).toContain(
      '<small role="status">Card data is ready. Updating deck-builder extras: card roles, example decks and Forge lists…</small>',
    );
  });

  it("names kept and missing deck builder data after success", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({
        state: "succeeded",
        reusedActiveSnapshot: false,
        deckData: {
          state: "done",
          sources: [
            { source: "cards", status: "kept" },
            { source: "tags", status: "missing" },
            { source: "refs", status: "updated" },
            { source: "forge-lists", status: "kept" },
          ],
        },
      }),
    });
    expect(html).toContain("Some deck-builder extras were not updated.");
    expect(html).toContain("Still using the earlier copy of: card list, Forge lists.");
    expect(html).toContain("Not available: card roles.");
    expect(html).not.toContain("example decks");
  });

  it("shows only the general line when the deck builder data failed", () => {
    const html = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({
        state: "succeeded",
        reusedActiveSnapshot: false,
        deckData: { state: "failed" },
      }),
    });
    expect(html).toContain("Some deck-builder extras were not updated.");
    expect(html).not.toContain("Still using the earlier copy of:");
    expect(html).not.toContain("Not available:");
  });

  it("does not say a card list was updated after an extras-only or included run", () => {
    const extras = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({
        state: "succeeded",
        deckData: {
          state: "done",
          sources: [
            { source: "tags", status: "updated" },
            { source: "boosters", status: "updated" },
          ],
        },
      }),
    });
    expect(extras).toContain("Deck-builder extras checked.");
    expect(extras).not.toContain("New card list checked and installed.");
    expect(extras).not.toContain("Already up to date");
    expect(extras).not.toContain("prices");
    const included = renderPanel({
      view: "card-data",
      catalogMaintenance: catalogWithRefresh({ state: "succeeded", origin: "included" }),
    });
    expect(included).toContain("The card list that came with the app is ready.");
    expect(included).not.toContain("New card list checked and installed.");
    expect(included).not.toContain("Deck-builder extras checked.");
  });

  it("shows nothing when every source updated or Forge is not installed", () => {
    for (const deckData of [
      {
        state: "done",
        sources: [
          { source: "cards", status: "updated" },
          { source: "tags", status: "updated" },
          { source: "refs", status: "updated" },
          { source: "forge-lists", status: "updated" },
        ],
      },
      {
        state: "done",
        sources: [
          { source: "cards", status: "updated" },
          { source: "tags", status: "updated" },
          { source: "refs", status: "updated" },
          { source: "forge-lists", status: "not-installed" },
        ],
      },
    ]) {
      const html = renderPanel({
        view: "card-data",
        catalogMaintenance: catalogWithRefresh({
          state: "succeeded",
          reusedActiveSnapshot: false,
          deckData,
        }),
      });
      expect(html).not.toContain("Some deck-builder extras were not updated.");
    }
  });
});

describe("maintenance backups view", () => {
  it("shows the folder, last checked time, and restore pointer for a verified backup", () => {
    const html = renderPanel({ backupMaintenance: verifiedBackup });
    expect(html).toContain("D:\\Archive Backups");
    expect(html).toContain(`Made and checked ${formatDateTime("2026-10-25T10:30:00.000Z")}.`);
    expect(html).not.toContain("Last verified backup");
    expect(html).toContain("How to go back to a backup");
    expect(html).toContain("Close the app, then follow the restore guide");
    expect(html).toContain("backup:restore");
  });

  // Protects #1932: the saved facts must survive a restart and a failed one-time run.
  it.each([
    ["a restart", { state: "idle" }],
    ["a failed run elsewhere", { state: "failed", error: "Authored", destinationDirectory: "E:\\One time" }],
  ] as const)("shows the saved folder and last good backup after %s", (_case, backup) => {
    const html = renderPanel({
      backupMaintenance: { backup, configuredDirectory: "D:\\Archive Backups" },
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Archive Backups",
          lastVerifiedAt: "2026-10-25T10:30:00.000Z",
        },
      },
    });
    expect(html).toContain("D:\\Archive Backups");
    expect(html).toContain(`Last good backup: ${formatDateTime("2026-10-25T10:30:00.000Z")}.`);
  });

  it("dates a finished backup instead of naming its internal file, or says the date is unknown", () => {
    const html = renderPanel({ backupMaintenance: verifiedBackup });
    expect(html).toContain(`Made and checked ${formatDateTime("2026-10-25T10:30:00.000Z")}.`);
    expect(html).not.toContain(verifiedBackup.backup.fileName);
    const undated = renderPanel({ backupMaintenance: { backup: { state: "succeeded", fileName: "bundle" } } });
    expect(undated).toContain("Made and checked date unknown.");
  });

  it("turns the dot off after a failed backup even when an older good one exists", () => {
    const html = renderPanel({
      backupMaintenance: {
        backup: { state: "failed", error: "No room on the drive.", destinationDirectory: "E:\\One time" },
      },
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Archive Backups",
          lastVerifiedAt: "2026-10-25T10:30:00.000Z",
        },
      },
    });
    const row = html.slice(html.indexOf('id="backup-heading"'), html.indexOf("automatic-backups"));
    expect(row).toContain("settings-dot settings-dot--off");
    expect(row).toContain("Backup failed");
    expect(row).toContain("No room on the drive.");
    expect(row).not.toContain("Backup failed: No room on the drive.");
    expect(row).toContain(`Last good backup: ${formatDateTime("2026-10-25T10:30:00.000Z")}.`);
  });

  it("shows unknown folder and time when no backup status exists", () => {
    const html = renderPanel({ backupMaintenance: null });
    expect(html).toContain("Backup folder");
    expect(html).toMatch(/<p id="backup-folder-description"[^>]*>unknown<\/p>/);
    expect(html).toContain("No backup yet. Making one takes a few minutes.");
    expect(html).not.toContain("Last verified backup");
    // The restore pointer is guidance, not a claimed backup fact.
    expect(html).toContain("How to go back to a backup");
    expect(html).toContain("Close the app, then follow the restore guide");
  });

  it("names an unreadable backup status as unknown", () => {
    const html = renderPanel({
      backupMaintenance: null,
      statusFailures: { ...NO_MAINTENANCE_STATUS_FAILURES, backup: "unknown" },
    });
    expect(html).toContain("Backup status could not be read. It is unknown.");
    expect(html).toMatch(/<p id="backup-folder-description"[^>]*>unknown<\/p>/);
  });

  it("shows only the automatic line for the configured same-drive folder", () => {
    const html = renderPanel({
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: false,
          destinationDirectory: "D:\\Archive Backups",
          quarantineRoot: "D:\\Project Trash",
          automaticRetirement: true,
        },
      },
    });
    expect(html).toContain("This is always on.");
    expect(html).not.toContain("Turn on replacement");
    expect(html).not.toContain("Stop managing");
  });

  it("keeps a stale record's reason and release control beside the automatic line", () => {
    const reason = "Replacement is on for D:\\Old Backups. Stop managing it first, then choose the new folder.";
    const html = renderPanel({
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Old Backups",
          quarantineRoot: "D:\\Project Trash",
          enrolledAt: "2026-10-22T12:00:00.000Z",
          automaticRetirement: true,
          reason,
        },
      },
    });
    expect(html).toContain("This is always on.");
    expect(html).toContain(reason);
    expect(html).toContain("Stop managing D:\\Old Backups");
    expect(html).not.toContain("Turn on replacement");
  });

  it("shows a refused unenroll message in the automatic branch", () => {
    const error = "The release request was refused (409). Wait for the current maintenance job.";
    const html = renderPanel({
      managedEnrollment: {
        availability: "available",
        error,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Old Backups",
          quarantineRoot: "D:\\Project Trash",
          enrolledAt: "2026-10-22T12:00:00.000Z",
          automaticRetirement: true,
          reason: "Replacement is on for D:\\Old Backups. Stop managing it first.",
        },
      },
    });
    expect(html).toContain(error);
    expect(html).toContain("Stop managing D:\\Old Backups");
  });

  it("shows the busy notice beside a disabled release control in the automatic branch", () => {
    const html = renderPanel({
      backupMaintenance: runningBackup,
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Old Backups",
          quarantineRoot: "D:\\Project Trash",
          enrolledAt: "2026-10-22T12:00:00.000Z",
          automaticRetirement: true,
          reason: "Replacement is on for D:\\Old Backups. Stop managing it first.",
        },
      },
    });
    expect(html).toContain("Stop managing D:\\Old Backups");
    expect(html.split("Wait until the running update, backup or check has finished.").length - 1).toBe(1);
  });

  it("shows a refused context with its reason and the release control, not the automatic line", () => {
    const reason = "The saved replacement setting predates folder identity checks. Stop managing the old folder first.";
    const html = renderPanel({
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: true,
          destinationDirectory: "D:\\Archive Backups",
          quarantineRoot: "D:\\Project Trash",
          enrolledAt: "2026-10-22T12:00:00.000Z",
          automaticRetirement: false,
          reason,
        },
      },
    });
    expect(html).toContain(reason);
    expect(html).toContain("Stop managing D:\\Archive Backups");
    expect(html).not.toContain("This is always on.");
    expect(html).not.toContain("Turn on replacement");
  });

  it("keeps the ordinary controls when automatic retirement does not apply", () => {
    const html = renderPanel({
      managedEnrollment: {
        availability: "available",
        error: null,
        status: {
          supported: true,
          enrolled: false,
          destinationDirectory: "D:\\Archive Backups",
          quarantineRoot: "D:\\Project Trash",
          automaticRetirement: false,
          backupLocation: "different-volume",
        },
      },
    });
    expect(html).not.toContain("This is always on.");
    expect(html).toContain("Turn on replacement for this folder");
  });
});

describe("remove saved pictures", () => {
  const mediaIdle = { cache: { configured: true }, hydrate: { state: "idle" } } as MediaMaintenance;

  async function mountRemoval(
    remove: (selection: PictureSelection) => Promise<PictureRemoval>,
    onEstimate: () => void = () => {},
  ) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/media/estimate")) {
          onEstimate();
          return Response.json({ missing: 3, estimatedBytes: 4096 });
        }
        throw new Error(`Unexpected request ${url}`);
      }),
    );
    await act(async () => {
      root.render(
        panelElement({
          view: "collection-images",
          writeToken: "token",
          mediaMaintenance: mediaIdle,
          onRemoveMediaPictures: remove,
        }),
      );
    });
    const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Which pictures?"]')!;
    await act(async () => {
      picker.value = "decks";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const row = container.querySelector("#remove-pictures-heading")?.closest(".settings-row") as HTMLElement | null;
    const rowButton = () => row!.querySelector("button")!;
    const dialogButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("dialog button")].find(
        (button) => button.textContent === label,
      );
    return {
      container,
      picker,
      rowElement: row!,
      rowButton,
      dialogButton,
      async close() {
        await act(async () => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      },
    };
  }

  it("requires confirmation, ignores Cancel, shows the result and reloads the count", async () => {
    let finish!: (value: PictureRemoval) => void;
    const remove = vi.fn(
      () =>
        new Promise<PictureRemoval>((resolve) => {
          finish = resolve;
        }),
    );
    let estimates = 0;
    const panel = await mountRemoval(remove, () => estimates++);
    try {
      await vi.waitFor(() => expect(estimates).toBe(1));
      expect(panel.rowButton().textContent).toBe("Remove pictures");
      expect(panel.rowButton().disabled).toBe(false);
      await act(async () => panel.rowButton().click());
      expect(remove).not.toHaveBeenCalled();
      expect(panel.container.textContent).toContain("Remove these pictures?");
      expect(panel.container.textContent).toContain("You can download them again later.");
      await act(async () => panel.dialogButton("Cancel")!.click());
      expect(remove).not.toHaveBeenCalled();
      expect(panel.container.textContent).not.toContain("Remove these pictures?");

      await act(async () => panel.rowButton().click());
      await act(async () => panel.dialogButton("Remove pictures")!.click());
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith({ kind: "decks" });
      expect(panel.rowButton().textContent).toBe("Removing…");
      expect(panel.rowButton().disabled).toBe(true);

      await act(async () => finish({ removed: 512, bytes: 48 * 1024 * 1024, kept: 30 }));
      expect(panel.container.textContent).toContain(
        "512 pictures removed (48.0 MiB). 30 stay because a deck or binder uses them.",
      );
      await vi.waitFor(() => expect(estimates).toBe(2));
      await act(async () => {
        panel.picker.value = "precons";
        panel.picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(panel.container.textContent).not.toContain("512 pictures removed");
    } finally {
      await panel.close();
    }
  });

  it("shows the server's failure text and falls back when there is none", async () => {
    const failing = await mountRemoval(async () => {
      throw new Error("Pictures are being saved. Stop that first.");
    });
    try {
      await act(async () => failing.rowButton().click());
      await act(async () => failing.dialogButton("Remove pictures")!.click());
      await vi.waitFor(() =>
        expect(failing.container.querySelector(".safety-error")?.textContent).toBe(
          "Pictures are being saved. Stop that first.",
        ),
      );
    } finally {
      await failing.close();
    }
    const fallback = await mountRemoval(async () => {
      throw new Error("");
    });
    try {
      await act(async () => fallback.rowButton().click());
      await act(async () => fallback.dialogButton("Remove pictures")!.click());
      await vi.waitFor(() =>
        expect(fallback.container.querySelector(".safety-error")?.textContent).toBe(
          "The pictures could not be removed.",
        ),
      );
    } finally {
      await fallback.close();
    }
  });

  it.each([
    [{ removed: 1, bytes: 2048, kept: 1 }, "1 picture removed (2.0 KiB). 1 stays because a deck or binder uses it."],
    [{ removed: 0, bytes: 0, kept: 2 }, "Nothing removed. 2 stay because a deck or binder uses them."],
    [{ removed: 0, bytes: 0, kept: 0 }, "No saved pictures to remove."],
  ])("formats the removal result %j", async (result, expected) => {
    const panel = await mountRemoval(async () => result as PictureRemoval);
    try {
      await act(async () => panel.rowButton().click());
      await act(async () => panel.dialogButton("Remove pictures")!.click());
      await vi.waitFor(() => expect(panel.rowElement.querySelector('[role="status"]')?.textContent).toBe(expected));
    } finally {
      await panel.close();
    }
  });

  it("is disabled without a selection and while a save runs", () => {
    const noSelection = renderPanel({
      view: "collection-images",
      writeToken: "token",
      mediaMaintenance: mediaIdle,
    });
    expect(noSelection).toMatch(
      /<button[^>]*class="safety-action safety-action--quiet"[^>]*disabled=""[^>]*>Remove pictures<\/button>/,
    );
    const saving = renderPanel({
      view: "collection-images",
      writeToken: "token",
      mediaMaintenance: { cache: { configured: true }, hydrate: { state: "running" } } as MediaMaintenance,
    });
    expect(saving).toMatch(
      /<button[^>]*class="safety-action safety-action--quiet"[^>]*disabled=""[^>]*>Remove pictures<\/button>/,
    );
  });
});

it("says what still needs the internet beside the picture downloads", () => {
  const html = renderPanel({
    view: "collection-images",
    writeToken: "token",
    mediaMaintenance: { cache: { configured: true }, hydrate: { state: "idle" } } as MediaMaintenance,
  });
  expect(html).toContain("What still needs the internet");
  expect(html).toContain("Everything else works offline.");
});

it("shows only the current estimate and starts pictures only on click", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const start = vi.fn(async () => {});
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("kind=decks") ? delayed : Response.json({ missing: 2, estimatedBytes: 2048 }),
    ),
  );
  try {
    const panel = panelElement({
      view: "collection-images",
      writeToken: "token",
      mediaMaintenance: { cache: { configured: true }, hydrate: { state: "idle" } } as MediaMaintenance,
    });
    await act(async () => {
      root.render(<MaintenancePanel {...panel.props} onStartMediaHydration={start} />);
    });
    const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Which pictures?"]')!;
    const save = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Save pictures",
    )!;
    const choose = async (value: string) =>
      act(async () => {
        picker.value = value;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
    await choose("decks");
    expect(save.disabled).toBe(true);
    await choose("precons");
    expect(container.textContent).toContain("2 pictures to download (about 2.0 KiB)");
    await act(async () => finish(Response.json({ missing: 999 })));
    expect(container.textContent).not.toContain("999");
    expect(start).not.toHaveBeenCalled();
    await act(async () => save.click());
    expect(start).toHaveBeenCalledWith({ kind: "precons" });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
