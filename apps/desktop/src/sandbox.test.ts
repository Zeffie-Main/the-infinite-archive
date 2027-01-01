import { describe, expect, it } from "vitest";
import { userNamespacesBlocked } from "./sandbox.js";

const files = (values: Record<string, string>) => (path: string) => {
  if (path in values) return values[path] as string;
  throw new Error("ENOENT");
};

describe("userNamespacesBlocked", () => {
  it("is false when no probe file exists or every file allows namespaces", () => {
    expect(userNamespacesBlocked(files({}))).toBe(false);
    expect(userNamespacesBlocked(files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "0\n" }))).toBe(
      false,
    );
  });
  it("is true for the Ubuntu AppArmor restriction, the Debian switch and a zero limit", () => {
    expect(userNamespacesBlocked(files({ "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1\n" }))).toBe(
      true,
    );
    expect(userNamespacesBlocked(files({ "/proc/sys/kernel/unprivileged_userns_clone": "0\n" }))).toBe(true);
    expect(userNamespacesBlocked(files({ "/proc/sys/user/max_user_namespaces": "0\n" }))).toBe(true);
  });
});
