import { isAppSender } from "./folder-picker.js";

export const CLIPBOARD_PERMISSIONS: readonly string[] = ["clipboard-read", "clipboard-sanitized-write"];

export function allowPermission(
  permission: string,
  requestingOrigin: string | undefined,
  appOrigin: string | undefined,
): boolean {
  return CLIPBOARD_PERMISSIONS.includes(permission) && isAppSender(requestingOrigin, appOrigin);
}
