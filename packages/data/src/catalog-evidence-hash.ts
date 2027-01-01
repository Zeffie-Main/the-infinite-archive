import { createHash } from "node:crypto";

/** JSON-compatible evidence without materializing one catalog-sized JSON string. */
export function catalogEvidenceSha256(value: unknown): string {
  const digest = createHash("sha256");
  const ancestors = new Set<object>();
  function write(item: unknown): void {
    if (item === null || typeof item !== "object") {
      const encoded = JSON.stringify(item);
      if (encoded === undefined) throw new TypeError("Unsupported catalog evidence value");
      digest.update(encoded); return;
    }
    if (ancestors.has(item)) throw new TypeError("Cyclic catalog evidence");
    if (Object.getPrototypeOf(item) !== Object.prototype && !Array.isArray(item)) {
      throw new TypeError("Catalog evidence requires plain objects and arrays");
    }
    ancestors.add(item);
    if (Array.isArray(item)) {
      digest.update("[");
      for (let i = 0; i < item.length; i++) {
        if (i) digest.update(",");
        const child: unknown = item[i];
        write(child === undefined || typeof child === "function" || typeof child === "symbol" ? null : child);
      }
      digest.update("]");
    } else {
      digest.update("{"); let count = 0;
      for (const [key, child] of Object.entries(item)) {
        if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
        if (count++) digest.update(",");
        digest.update(JSON.stringify(key)).update(":"); write(child);
      }
      digest.update("}");
    }
    ancestors.delete(item);
  }
  write(value); return digest.digest("hex");
}
