import { describe, expect, it } from "vitest";
import {
  backupLocationNotice,
  backupLocationNoticeFor,
  backupReplacementConfirmationScope,
  backupReplacementOutcomeView,
  backupReplacementStopLabel,
  backupReplacementView,
  type ManagedEnrollmentMaintenance,
  managedEnrollmentConfirmation,
  managedEnrollmentEndpoints,
} from "./backup-replacement-view.js";

const notEnrolled = (overrides: Record<string, unknown> = {}): ManagedEnrollmentMaintenance => ({
  availability: "available",
  error: null,
  status: {
    supported: true,
    enrolled: false,
    destinationDirectory: "D:\\Archive Backups",
    quarantineRoot: "D:\\Project Trash",
    ...overrides,
  },
});

describe("backup replacement view states", () => {
  it("starts in a distinct loading state without claiming anything", () => {
    expect(backupReplacementView({ status: null, availability: "loading", error: null })).toEqual({ state: "loading" });
    // An available read with no parsed status is still not an enrollment.
    expect(backupReplacementView({ status: null, availability: "available", error: null })).toEqual({
      state: "loading",
    });
  });

  it("reports an unreadable status with its own message and no controls", () => {
    expect(
      backupReplacementView({
        status: null,
        availability: "error",
        error: "Request failed (500)",
      }),
    ).toEqual({ state: "unavailable", message: "Request failed (500)" });
    expect(backupReplacementView({ status: null, availability: "error", error: null })).toEqual({
      state: "unavailable",
      message: "Backup replacement status could not be read.",
    });
  });

  it("renders an unsupported layout as one honest line", () => {
    const reason = "Managed backup storage layout is not supported on this volume.";
    expect(
      backupReplacementView({
        status: { supported: false, reason },
        availability: "available",
        error: null,
      }),
    ).toEqual({ state: "unsupported", message: reason });
  });

  it("keeps the folder, Trash path and any status reason when not enrolled", () => {
    const reason = "The selected backup folder changed; enroll it to replace backups automatically.";
    const enrollment = notEnrolled({ reason });
    expect(backupReplacementView(enrollment)).toEqual({
      state: "not-enrolled",
      folder: "D:\\Archive Backups",
      quarantineRoot: "D:\\Project Trash",
      reason,
    });
  });

  it("never invents a Trash path the status did not report", () => {
    const enrollment = notEnrolled({ quarantineRoot: undefined });
    expect(backupReplacementView(enrollment)).toEqual({
      state: "not-enrolled",
      folder: "D:\\Archive Backups",
    });
    // A folder-changed reason survives even when only the folder is known.
    expect(backupReplacementView(notEnrolled({ quarantineRoot: undefined, reason: "Enroll again." }))).toEqual({
      state: "not-enrolled",
      folder: "D:\\Archive Backups",
      reason: "Enroll again.",
    });
  });

  it("shows only the automatic line when no enrollment record exists", () => {
    expect(backupReplacementView(notEnrolled({ automaticRetirement: true }))).toEqual({ state: "automatic" });
  });

  it("keeps a stale record's reason and release folder beside the automatic line", () => {
    const reason = "Replacement is on for D:\\Old Backups. Stop managing it first, then choose the new folder.";
    expect(
      backupReplacementView(
        notEnrolled({
          enrolled: true,
          automaticRetirement: true,
          destinationDirectory: "D:\\Old Backups",
          reason,
          enrolledAt: "2026-10-22T12:00:00.000Z",
        }),
      ),
    ).toEqual({ state: "automatic", folder: "D:\\Old Backups", reason });
  });

  it("keeps the ordinary not-enrolled and enrolled controls while automatic retirement does not apply", () => {
    expect(backupReplacementView(notEnrolled({ automaticRetirement: false }))).toMatchObject({
      state: "not-enrolled",
    });
    expect(
      backupReplacementView(
        notEnrolled({
          enrolled: true,
          automaticRetirement: false,
          reason: "Replacement is on for D:\\Archive Backups. Stop managing it first.",
        }),
      ),
    ).toMatchObject({ state: "enrolled" });
  });

  it("keeps the managed folder visible and names the release action when another folder is selected", () => {
    const reason = "Replacement is on for D:\\Archive Backups. Stop managing it first, then choose the new folder.";
    const view = backupReplacementView(
      notEnrolled({
        enrolled: true,
        destinationDirectory: "D:\\Archive Backups",
        quarantineRoot: "D:\\Project Trash",
        enrolledAt: "2026-10-22T12:00:00.000Z",
        reason,
      }),
    );
    expect(view).toEqual({
      state: "enrolled",
      folder: "D:\\Archive Backups",
      reason,
    });
    expect(backupReplacementStopLabel(view.state === "enrolled" ? view.folder : undefined)).toBe(
      "Stop managing D:\\Archive Backups",
    );
  });

  it("names the release action honestly without a reported folder", () => {
    expect(backupReplacementStopLabel(undefined)).toBe("Stop managing this folder");
  });

  it("shows the enrolled folder and preserves a status reason", () => {
    const enrollment: ManagedEnrollmentMaintenance = {
      availability: "available",
      error: null,
      status: {
        supported: true,
        enrolled: true,
        destinationDirectory: "D:\\Archive Backups",
        quarantineRoot: "D:\\Project Trash",
        enrolledAt: "2026-10-22T12:00:00.000Z",
      },
    };
    expect(backupReplacementView(enrollment)).toEqual({
      state: "enrolled",
      folder: "D:\\Archive Backups",
    });
    expect(
      backupReplacementView({
        ...enrollment,
        status: { ...enrollment.status!, reason: "The backup folder's Trash location changed." },
      }),
    ).toEqual({
      state: "enrolled",
      folder: "D:\\Archive Backups",
      reason: "The backup folder's Trash location changed.",
    });
  });
});

describe("backup replacement outcome", () => {
  it("renders nothing for none or a missing outcome", () => {
    expect(backupReplacementOutcomeView(undefined)).toBeNull();
    expect(backupReplacementOutcomeView({ status: "none" })).toBeNull();
  });

  it("distinguishes confirmed deletion from observed absence", () => {
    expect(backupReplacementOutcomeView({ status: "deleted" })).toEqual({
      kind: "deleted",
      text: "The previous backup was deleted.",
    });
    expect(backupReplacementOutcomeView({ status: "absent" })).toEqual({
      kind: "absent",
      text: "The previous backup is absent from the selected folder. Deletion could not be confirmed.",
    });
  });

  it("reports a legacy verified retirement with the exact quarantine path", () => {
    expect(
      backupReplacementOutcomeView({
        status: "retired",
        safeToDelete: true,
        quarantinePath: "D:\\Project Trash\\managed-retired-predecessor-1",
        receiptPath: "D:\\Project Trash\\receipt.json",
      }),
    ).toEqual({
      kind: "retired",
      text: "The previous backup was moved to D:\\Project Trash\\managed-retired-predecessor-1; you can delete it.",
    });
  });

  it("reports a pending removal with its reason and keeps the new backup safe", () => {
    expect(
      backupReplacementOutcomeView({
        status: "pending",
        safeToDelete: false,
        reason: "The predecessor was still in use.",
        sourcePath: "D:\\Archive Backups\\previous.bundle",
      }),
    ).toEqual({
      kind: "pending",
      text: "The previous backup still needs attention. The predecessor was still in use. Your new backup is safe.",
    });
  });

  it("adds the sentence period when the service reason has none", () => {
    expect(
      backupReplacementOutcomeView({
        status: "pending",
        safeToDelete: false,
        reason: "The predecessor was still in use",
        sourcePath: "D:\\Archive Backups\\previous.bundle",
      })?.text,
    ).toBe("The previous backup still needs attention. The predecessor was still in use. Your new backup is safe.");
  });
});

describe("managed enrollment request contract", () => {
  it("uses the explicit confirmation endpoints and body", () => {
    expect(managedEnrollmentEndpoints).toEqual({
      enroll: "/api/system/backup/managed/enroll",
      unenroll: "/api/system/backup/managed/unenroll",
    });
    expect(managedEnrollmentConfirmation()).toEqual({ confirm: true });
  });
});

describe("backup replacement confirmation scope", () => {
  it("changes with the folder or Trash location so an earlier tick cannot enroll another folder", () => {
    const a = backupReplacementConfirmationScope(backupReplacementView(notEnrolled()));
    const sameAgain = backupReplacementConfirmationScope(backupReplacementView(notEnrolled()));
    const otherFolder = backupReplacementConfirmationScope(
      backupReplacementView(notEnrolled({ destinationDirectory: "E:\Other" })),
    );
    const otherTrash = backupReplacementConfirmationScope(
      backupReplacementView(notEnrolled({ quarantineRoot: "E:\Project Trash" })),
    );
    expect(sameAgain).toBe(a);
    expect(otherFolder).not.toBe(a);
    expect(otherTrash).not.toBe(a);
  });

  it("is empty when there is nothing to confirm", () => {
    expect(
      backupReplacementConfirmationScope(backupReplacementView({ status: null, availability: "loading", error: null })),
    ).toBe("");
  });
});

describe("backup location notice", () => {
  // Protects #116: same drive warns, unknown says unknown, a different drive is silent.
  it("warns for the same drive, says unknown for an unread one and stays silent for another drive", () => {
    expect(backupLocationNotice("same-volume")).toMatch(/same drive/u);
    expect(backupLocationNotice("unknown")).toMatch(/unknown/u);
    expect(backupLocationNotice(undefined)).toMatch(/unknown/u);
    expect(backupLocationNotice("different-volume")).toBeNull();
  });
});

describe("backup location notice for the shown folder", () => {
  // Protects #116: the warning follows the folder the panel shows, ignoring case and trailing separators, and never appears for another folder or none.
  it("matches Windows paths loosely and stays silent otherwise", () => {
    const status = notEnrolled({ backupLocation: "same-volume" }).status;
    expect(backupLocationNoticeFor(status, "d:\\archive backups\\")).toMatch(/same drive/u);
    expect(backupLocationNoticeFor(status, "D:\\Other")).toBeNull();
    expect(backupLocationNoticeFor(status, undefined)).toBeNull();
    expect(backupLocationNoticeFor({ supported: true, enrolled: false }, "D:\\Archive Backups")).toBeNull();
  });
});
