import { useMemo, useRef, type ComponentProps, type RefObject } from "react";
import type { SettingsSection } from "../navigation.js";
import { Icon } from "../shared/icons.js";
import { labels, SettingsOverlay } from "./settings-overlay.js";
import { isMaintenanceRunning, type MaintenanceController } from "./useMaintenance.js";
import "./maintenance-gear.css";

type MaintenanceIndicator = {
  tone: "running" | "error" | "offline";
  visible: string;
  detail: string;
  section?: SettingsSection;
};

// The closed gear reports only two truthful signals: job states published by the
// service, and an explicitly typed request error. A success/info notice is never
// promoted to an error, and a request failure never invents a failed job state.
function maintenanceIndicator(controller: MaintenanceController, browserOnline: boolean): MaintenanceIndicator | null {
  const running = isMaintenanceRunning(controller);
  const failures: Array<{ name: string; section: SettingsSection }> = [];
  if (controller.rulesMaintenance?.refresh.state === "failed") {
    failures.push({ name: "rules refresh", section: "rules" });
  }
  if (controller.catalogMaintenance?.refresh.state === "failed") {
    failures.push({ name: "catalog refresh", section: "card-data" });
  }
  if (controller.backupMaintenance?.backup.state === "failed") {
    failures.push({ name: "backup", section: "backups" });
  }
  if (controller.mediaMaintenance?.hydrate.state === "failed") {
    failures.push({ name: "image caching", section: "collection-images" });
  }
  if (
    controller.managedStorage.status?.supported === true &&
    controller.managedStorage.status.observation.state === "failed"
  ) {
    failures.push({ name: "storage observation", section: "storage" });
  }
  const requestFailure =
    controller.operationNotice?.kind === "error" && controller.operationNotice.message
      ? controller.operationNotice
      : null;

  const visible: string[] = [];
  const detail: string[] = [];
  let section: SettingsSection | undefined;
  if (running) {
    visible.push("Running");
    detail.push("A maintenance job is running.");
  }
  if (failures.length > 0) {
    visible.push("Failed");
    detail.push(
      failures.length === 1
        ? `Maintenance needs attention: ${failures[0]!.name} failed.`
        : `Maintenance needs attention: ${failures.map((failure) => failure.name).join(", ")} failed.`,
    );
    section = failures[0]!.section;
  } else if (requestFailure) {
    visible.push("Attention");
    detail.push(`Maintenance needs attention: ${requestFailure.message}`);
    section = requestFailure.section;
  }
  if (visible.length === 0 && !browserOnline) {
    visible.push("Offline");
    detail.push("Offline. Saved data remains available; network-dependent maintenance is disabled.");
  }
  if (visible.length === 0) return null;
  return {
    tone: failures.length > 0 || requestFailure ? "error" : running ? "running" : "offline",
    visible: visible.join(" · "),
    detail: detail.join(" "),
    ...(section ? { section } : {}),
  };
}

export function MaintenanceGear({
  section,
  onOpen,
  ...props
}: Omit<ComponentProps<typeof SettingsOverlay>, "trigger" | "onNavigate"> & {
  onOpen: (section?: SettingsSection) => void;
}) {
  const gear = useRef<HTMLButtonElement>(null);
  const sign = useRef<HTMLButtonElement>(null);
  const openedFromSign = useRef(false);
  // SettingsOverlay returns focus through this ref; resolve it at close time so
  // a still-present sign keeps focus, otherwise the gear does.
  const trigger = useMemo(() => {
    const ref: RefObject<HTMLButtonElement | null> = { current: null };
    Object.defineProperty(ref, "current", {
      get: () => (openedFromSign.current && sign.current ? sign.current : gear.current),
    });
    return ref;
  }, []);
  const open = section !== null;
  const indicator = maintenanceIndicator(props.controller, props.browserOnline);
  const sectionTitle = labels[indicator?.section ?? "display"];
  const signLabel = indicator ? `${indicator.visible}: open ${sectionTitle}` : "";
  const openFromSign = () => {
    openedFromSign.current = true;
    if (indicator?.section) onOpen(indicator.section);
    else onOpen();
  };

  return (
    <>
      <div className="maintenance-gear">
        {indicator?.tone === "error" ? (
          <>
            <button
              ref={sign}
              type="button"
              className="maintenance-gear-status maintenance-gear-status--error maintenance-gear-status--action"
              aria-label={signLabel}
              onClick={openFromSign}
            >
              <span className="maintenance-gear-status-dot" aria-hidden="true" />
              <span className="maintenance-gear-status-text" aria-hidden="true">
                {indicator.visible}
              </span>
            </button>
            <span id="maintenance-gear-status" className="maintenance-visually-hidden" role="status">
              {indicator.detail}
            </span>
          </>
        ) : (
          indicator && (
            <span
              id="maintenance-gear-status"
              className={`maintenance-gear-status maintenance-gear-status--${indicator.tone}`}
              role="status"
            >
              <span className="maintenance-gear-status-dot" aria-hidden="true" />
              <span className="maintenance-gear-status-text" aria-hidden="true">
                {indicator.visible}
              </span>
              <span className="maintenance-visually-hidden">{indicator.detail}</span>
            </span>
          )
        )}
        <button
          ref={gear}
          type="button"
          className="maintenance-gear-button"
          aria-label="Settings"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls="settings-overlay"
          aria-describedby={indicator ? "maintenance-gear-status" : undefined}
          onClick={() => {
            openedFromSign.current = false;
            onOpen();
          }}
        >
          <Icon name="gear" className="ui-icon--button" />
        </button>
      </div>
      <SettingsOverlay {...props} section={section} onNavigate={onOpen} trigger={trigger} />
    </>
  );
}
