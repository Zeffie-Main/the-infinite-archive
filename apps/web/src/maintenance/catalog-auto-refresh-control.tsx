import { catalogAutoRefreshSettingSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { SettingsRow, SettingsSwitch } from "./settings-row.js";

type Setting = ReturnType<typeof catalogAutoRefreshSettingSchema.parse>;

/** The start-up card-data refresh is on unless this switch is turned off; progress shows in the refresh status above. */
export function CatalogAutoRefreshControl({ active, writeToken }: { active: boolean; writeToken: string }) {
  const [setting, setSetting] = useState<Setting | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void readApiJson("/api/catalog/auto-refresh").then(
      (value) => {
        if (!disposed) setSetting(parseWire(catalogAutoRefreshSettingSchema, value));
      },
      (cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : "The setting could not be read.");
      },
    );
    return () => {
      disposed = true;
    };
  }, [active]);
  async function save(enabled: boolean) {
    setPending(true);
    setError(null);
    try {
      setSetting(
        parseWire(
          catalogAutoRefreshSettingSchema,
          await writeApiJson("/api/catalog/auto-refresh", { method: "POST", writeToken, body: { enabled } }),
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The setting could not be saved.");
    } finally {
      setPending(false);
    }
  }
  if (setting && !setting.supported) return null;
  return (
    <SettingsRow
      id="auto-refresh"
      title="Update by itself"
      description="Looks for new cards when the app starts."
      notes={
        <>
          {!setting && !error && <p role="status">Checking whether card updates start by themselves…</p>}
          {pending && <p role="status">Saving the update setting…</p>}
          {error && (
            <p className="safety-error" role="status">
              {error}
            </p>
          )}
        </>
      }
    >
      <SettingsSwitch
        checked={setting?.enabled ?? false}
        disabled={pending || !writeToken || !setting}
        onChange={(checked) => void save(checked)}
      />
    </SettingsRow>
  );
}
