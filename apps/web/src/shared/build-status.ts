import { type BuildStatusResponse, buildStatusSchema } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";

export type BuildState = BuildStatusResponse["state"];

export function buildNoticeText(state: BuildState): string | null {
  if (state === "build-and-restart-pending") return "Build and restart pending";
  if (state === "restart-pending") return "Restart pending";
  return null;
}

export async function readBuildState(signal?: AbortSignal): Promise<BuildState> {
  return parseWire(buildStatusSchema, await readApiJson("/api/build-status", { signal })).state;
}
