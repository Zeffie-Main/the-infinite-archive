import { localAiStatusSchema, type LocalAiStatus } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { SettingsRow, SettingsSwitch } from "./settings-row.js";

const problemLines: Record<NonNullable<LocalAiStatus["problem"]>, string> = {
  "no-folder": "Enter the folder that holds the local AI.",
  "no-engine": "No engine found. The folder needs a folder named engine with llama-server in it.",
  "no-model": "No model found. Put a .gguf file in the folder named models.",
};

export function LocalAiControls({ active, writeToken }: { active: boolean; writeToken: string }) {
  const [status, setStatus] = useState<LocalAiStatus | null>(null);
  const [folderText, setFolderText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void readApiJson<unknown>("/api/chat/local-ai").then(
      (value) => {
        if (disposed) return;
        try {
          const loaded = parseWire(localAiStatusSchema, value);
          setStatus(loaded);
          setFolderText(loaded.folder);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "The local AI setting could not be read.");
        }
      },
      (cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : "The local AI setting could not be read.");
      },
    );
    return () => {
      disposed = true;
    };
  }, [active]);

  async function save(settings: { enabled: boolean; folder: string; model: string | null }, savedFolder = false) {
    setPending(true);
    setError(null);
    try {
      const saved = parseWire(
        localAiStatusSchema,
        await writeApiJson<unknown>("/api/chat/local-ai", { method: "POST", writeToken, body: settings }),
      );
      setStatus(saved);
      if (savedFolder) setFolderText(saved.folder);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The local AI setting could not be saved.");
    } finally {
      setPending(false);
    }
  }

  const modelValue = status ? (status.model ?? status.models[0] ?? "") : "";

  return (
    <>
      <SettingsRow
        id="local-ai-use"
        title="Use the local AI"
        description="Starts when the chat can't read a sentence and closes after 5 minutes without use. It takes a lot of memory while it runs."
        notes={
          <>
            {!status && !error && <p role="status">Checking the local AI settings…</p>}
            {pending && <p role="status">Saving the local AI settings…</p>}
            {error && (
              <p className="safety-error" role="status">
                {error}
              </p>
            )}
          </>
        }
      >
        <SettingsSwitch
          checked={status?.enabled ?? false}
          disabled={pending || !writeToken || !status || !status.folder}
          onChange={(checked) => {
            if (status) void save({ enabled: checked, folder: status.folder, model: status.model });
          }}
        />
      </SettingsRow>
      <SettingsRow
        id="local-ai-folder"
        title="Folder"
        description="The folder on this PC with the engine and models folders in it."
        notes={
          status?.problem ? (
            <p className="safety-error" role="status">
              {problemLines[status.problem]}
            </p>
          ) : undefined
        }
      >
        <div className="filter-input-line">
          <input
            type="text"
            aria-label="Local AI folder"
            value={folderText}
            spellCheck={false}
            autoComplete="off"
            disabled={!status || pending}
            onChange={(event) => setFolderText(event.currentTarget.value)}
          />
          <button
            type="button"
            className="safety-action safety-action--quiet"
            disabled={!status || pending || !writeToken || folderText === status.folder}
            onClick={() => {
              if (status) void save({ enabled: status.enabled, folder: folderText, model: status.model }, true);
            }}
          >
            Save folder
          </button>
        </div>
      </SettingsRow>
      {status && status.models.length > 0 && (
        <SettingsRow
          id="local-ai-model"
          title="Model"
          description="A small model is enough for most sentences. Bigger models start slower and can fill this PC's memory."
        >
          <div className="collection-export-controls">
            <select
              aria-label="Local AI model"
              value={modelValue}
              disabled={pending || !writeToken}
              onChange={(event) => {
                if (status)
                  void save({ enabled: status.enabled, folder: status.folder, model: event.currentTarget.value });
              }}
            >
              {status.models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </div>
        </SettingsRow>
      )}
    </>
  );
}
