import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Linux/macOS stand-in for DPAPI: AES-256-GCM under a per-user key file only the user can read. */
export function posixSeal(
  keyPath: string,
  currentUid: number | undefined = process.getuid?.(),
  platform: NodeJS.Platform = process.platform,
) {
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const temporary = `${keyPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  const info = lstatSync(keyPath);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size !== 32 ||
    (platform !== "win32" && (info.uid !== currentUid || (info.mode & 0o077) !== 0))
  )
    throw new Error("Catalog stamp key is damaged or readable by others");
  const key = readFileSync(keyPath);
  if (key.length !== 32) throw new Error("Catalog stamp key is damaged or readable by others");
  return {
    seal(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    unseal(value: string) {
      const bytes = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}
