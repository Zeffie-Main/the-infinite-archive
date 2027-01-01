export type MotionPreference = "system" | "always";

const motionKey = "mtg-tool.motion.v1";

export function readMotionPreference(): MotionPreference {
  try {
    return window.localStorage.getItem(motionKey) === "always" ? "always" : "system";
  } catch {
    return "system";
  }
}

/** CSS reads `data-motion="always"` on the root to skip its reduced-motion rules. */
export function applyMotionPreference(preference: MotionPreference): void {
  if (preference === "always") document.documentElement.dataset.motion = "always";
  else delete document.documentElement.dataset.motion;
}

export function writeMotionPreference(preference: MotionPreference): void {
  try {
    window.localStorage.setItem(motionKey, preference);
  } catch {
    /* The choice still applies for this session when storage is unavailable. */
  }
  applyMotionPreference(preference);
}
