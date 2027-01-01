import { win32 } from "node:path";

export function saveDialogOptions(suggestedName: string): { title: string; defaultPath: string } {
  let name = win32
    .basename(suggestedName)
    .replace(/[\u0000-\u001f]/gu, "")
    .replace(/[. ]+$/gu, "");
  const base = (name.split(".")[0] ?? "").trimEnd();
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(base)) name = `_${name}`;
  return { title: "Save export", defaultPath: name || "download" };
}
