export type BuildTutorialPreference = "closed" | "done";
export type BuildTutorialVisit = "offer" | "reminder" | "none";

const buildTutorialKey = "mtg-tool.build-tutorial.v1";

/** Last value written in this app run when storage refuses the write (#324). */
let fallback: BuildTutorialPreference | undefined;

function parseBuildTutorialPreference(value: string | null): BuildTutorialPreference | undefined {
  return value === "closed" || value === "done" ? value : undefined;
}

function readStored(): BuildTutorialPreference | undefined {
  try {
    return parseBuildTutorialPreference(window.localStorage.getItem(buildTutorialKey));
  } catch {
    return undefined;
  }
}

/** What the next Build-mode visit should show: the window, the one reminder line, or nothing. */
export function readBuildTutorialVisit(): BuildTutorialVisit {
  const preference = readStored() ?? fallback;
  return preference === "done" ? "none" : preference === "closed" ? "reminder" : "offer";
}

export function writeBuildTutorialPreference(preference: BuildTutorialPreference): void {
  try {
    window.localStorage.setItem(buildTutorialKey, preference);
    fallback = undefined;
  } catch {
    /* The in-memory fallback still keeps the window from returning again this run. */
    fallback = preference;
  }
}
