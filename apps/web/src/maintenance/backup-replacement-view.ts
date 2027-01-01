import type { ManagedBackupEnrollmentStatus, ManagedBackupLocation, ManagedBackupRetirement } from "@mtg-tool/shared";

/**
 * Enrollment state for replacing the previous verified backup. `status` is the
 * strict shared contract; `availability`/`error` describe only this browser's
 * read or guarded-write outcome, never an inferred enrollment.
 */
export type ManagedEnrollmentMaintenance = {
  status: ManagedBackupEnrollmentStatus | null;
  availability: "loading" | "available" | "error";
  error: string | null;
};

/**
 * Presentation state for the "Keep only the newest backup" section. It is
 * derived only from the strict enrollment status plus this browser's read
 * outcome, so an unsupported or unreadable endpoint can never render an
 * enrollment the service did not report.
 */
export type BackupReplacementView =
  | { state: "loading" }
  | { state: "unavailable"; message: string }
  | { state: "unsupported"; message: string }
  | { state: "automatic"; folder?: string; reason?: string }
  | { state: "not-enrolled"; folder?: string; quarantineRoot?: string; reason?: string }
  | { state: "enrolled"; folder?: string; reason?: string };

export function backupReplacementView(enrollment: ManagedEnrollmentMaintenance): BackupReplacementView {
  if (enrollment.availability === "loading") return { state: "loading" };
  if (enrollment.availability === "error")
    return {
      state: "unavailable",
      message: enrollment.error ?? "Backup replacement status could not be read.",
    };
  const status = enrollment.status;
  // An available read always carries a parsed status; treat a missing one as a
  // loading read rather than guessing a folder or enrollment.
  if (!status) return { state: "loading" };
  if (!status.supported) return { state: "unsupported", message: status.reason };
  const folder = status.destinationDirectory;
  const reason = status.reason;
  if (status.automaticRetirement === true)
    return {
      state: "automatic",
      // A stale record for another folder is still the only place the user can
      // release it; keep its reason and release action beside the automatic line.
      ...(status.enrolled && folder ? { folder } : {}),
      ...(status.enrolled && reason ? { reason } : {}),
    };
  if (status.enrolled)
    return {
      state: "enrolled",
      ...(folder ? { folder } : {}),
      ...(reason ? { reason } : {}),
    };
  const quarantineRoot = status.quarantineRoot;
  return {
    state: "not-enrolled",
    ...(folder ? { folder } : {}),
    ...(quarantineRoot ? { quarantineRoot } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Plain-language drive warning for the chosen backup folder. It never blocks a
 * backup; an unreported or unreadable volume is `unknown`, never a safe copy.
 */
/** Same folder regardless of case or trailing separators (Windows paths), so the warning always belongs to the folder shown. */
const sameFolder = (left: string, right: string) =>
  left.replace(/[\\/]+$/u, "").toLowerCase() === right.replace(/[\\/]+$/u, "").toLowerCase();

export function backupLocationNoticeFor(
  status: ManagedBackupEnrollmentStatus | null | undefined,
  shownFolder: string | undefined,
): string | null {
  if (!status?.supported || !status.destinationDirectory || !shownFolder) return null;
  return sameFolder(status.destinationDirectory, shownFolder) ? backupLocationNotice(status.backupLocation) : null;
}

export function backupLocationNotice(location: ManagedBackupLocation | undefined): string | null {
  if (location === "different-volume") return null;
  if (location === "same-volume")
    return "This folder is on the same drive as the app. If that drive breaks, you lose both. A folder on another drive is safer.";
  return "The app could not compare this folder's drive with the drive where the app data is kept. Whether they are separate drives is unknown, not a confirmed separate copy.";
}

export const backupReplacementExplanation = "Each new verified backup permanently deletes the previous one.";

export type BackupReplacementOutcome = { kind: "deleted" | "absent" | "retired" | "pending"; text: string };

/**
 * Last replacement outcome attached to the verified backup status. `none` (and
 * a status without an outcome) renders nothing at all.
 */
export function backupReplacementOutcomeView(
  replacement: ManagedBackupRetirement | undefined,
): BackupReplacementOutcome | null {
  if (!replacement || replacement.status === "none") return null;
  if (replacement.status === "deleted") return { kind: "deleted", text: "The previous backup was deleted." };
  if (replacement.status === "absent")
    return {
      kind: "absent",
      text: "The previous backup is absent from the selected folder. Deletion could not be confirmed.",
    };
  if (replacement.status === "retired")
    return {
      kind: "retired",
      text: `The previous backup was moved to ${replacement.quarantinePath}; you can delete it.`,
    };
  // Reasons come from the service as prose; do not double a terminal period.
  const reason = /[.!?]$/u.test(replacement.reason) ? replacement.reason : `${replacement.reason}.`;
  return {
    kind: "pending",
    text: `The previous backup still needs attention. ${reason} Your new backup is safe.`,
  };
}

/** The release control names the managed folder, even when another folder is selected. */
export function backupReplacementStopLabel(folder: string | undefined): string {
  return folder ? `Stop managing ${folder}` : "Stop managing this folder";
}

export const managedEnrollmentEndpoints = {
  enroll: "/api/system/backup/managed/enroll",
  unenroll: "/api/system/backup/managed/unenroll",
} as const;

/** Every enrollment change carries an explicit confirmation; the API rejects anything else. */
export function managedEnrollmentConfirmation(): { confirm: true } {
  return { confirm: true };
}

/**
 * A confirmation belongs to one folder and Trash location. When either changes
 * (for example the backup folder is switched while this section stays mounted),
 * the earlier tick must not carry over to enroll a different folder.
 */
export function backupReplacementConfirmationScope(view: ReturnType<typeof backupReplacementView>): string {
  return view.state === "not-enrolled" ? `${view.folder ?? ""}\0${view.quarantineRoot ?? ""}` : "";
}
