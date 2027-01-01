// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { formatDateTime } from "../shared/formatting.js";
import { CommanderProfileControls } from "./commander-profile-controls.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

const installedAt = "2026-10-03T12:00:00Z";
const retrievedAt = "2026-10-02T03:00:00Z";
const SOURCES = [
  {
    kind: "scryfall-oracle-cards",
    url: "https://example.test/commander/oracle",
    retrievedAt,
    declaredEffectiveDate: "2026-10-01",
    contentSha256: "b".repeat(64),
  },
];
const ACTIVE = {
  profileId: "commander-rules-2026-10",
  effectiveDate: "2026-10-01",
  artifactSha256: "a".repeat(64),
  sources: SOURCES,
  bannedCardCount: 42,
  conditionalRestrictionCount: 3,
  catalogSourceSnapshotId: "11111111-1111-4111-8111-111111111111",
  factsSourceSnapshotId: "22222222-2222-4222-8222-222222222222",
  installedAt,
};

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60_000).toISOString();
}

async function renderProfile(status: unknown): Promise<{ html: string; fetchMock: ReturnType<typeof vi.fn> }> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(status), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<CommanderProfileControls browserOnline writeToken="token" writerBusy={false} />);
    });
    return { html: container.innerHTML, fetchMock };
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

function availableStatus(activation: unknown): unknown {
  return {
    state: "available",
    active: ACTIVE,
    candidate: null,
    setup: { state: "ready" },
    activation,
  };
}

it("shows the installed profile's source and retrieval time as current after a recent check", async () => {
  const lastCheckedAt = hoursAgo(1);
  const { html, fetchMock } = await renderProfile(
    availableStatus({
      outcome: "no-op",
      reason: null,
      lastCheckedAt,
      pending: null,
      advanceAvailable: false,
    }),
  );
  expect(html).toContain('data-source-status="commander-profile"');
  expect(html).toContain('data-source-freshness="current"');
  expect(html).toContain("Rules are up to date");
  expect(html).toContain("Last updated");
  expect(html).toContain(`${formatDateTime(installedAt)}</time> from scryfall-oracle-cards`);
  expect(html).toContain(`retrieved <time datetime="${retrievedAt}">${formatDateTime(retrievedAt)}</time>`);
  expect(html).toContain("Next: No action needed.");
  // One status read feeds the line; freshness adds no request of its own.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/commander-profile/status");
});

it("keeps a profile with no recorded successful check unknown, never current", async () => {
  const { html } = await renderProfile(availableStatus(undefined));
  expect(html).toContain('data-source-freshness="unknown"');
  expect(html).toContain("Rules have not been checked yet");
  expect(html).not.toContain("Rules are up to date");
  expect(html).toContain("Last updated");
  expect(html).toContain(formatDateTime(installedAt));
  expect(html).toContain("Next: Check now to establish a known state.");
});

it("marks an unapplied newer dated profile stale", async () => {
  const { html } = await renderProfile(
    availableStatus({
      outcome: "pending",
      reason: null,
      lastCheckedAt: hoursAgo(1),
      pending: { profileId: "commander-rules-2026-12", effectiveDate: "2026-12-15" },
      advanceAvailable: false,
    }),
  );
  expect(html).toContain('data-source-freshness="stale"');
  expect(html).toContain("Rules are out of date");
  expect(html).not.toContain("Rules are up to date");
  expect(html).toContain("Next: Check now when convenient.");
});

it("marks a failed last check blocked with the plain reason", async () => {
  const { html } = await renderProfile(
    availableStatus({
      outcome: "failed",
      reason: "scryfall-archive-missing",
      lastCheckedAt: hoursAgo(1),
      pending: null,
      advanceAvailable: false,
    }),
  );
  expect(html).toContain('data-source-freshness="blocked"');
  expect(html).toContain("Rules check failed");
  expect(html).not.toContain("Rules are up to date");
  expect(html).toContain("The Scryfall card data download is unavailable. The installed rules are unchanged.");
  expect(html).toContain("Next: Resolve the error, then try again.");
});
