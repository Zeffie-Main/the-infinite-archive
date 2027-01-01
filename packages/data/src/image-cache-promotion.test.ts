import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrintingImageCache } from "./image-cache.js";

// Force atomic promotion to fail so the cleanup path that removes already-written
// .part files is exercised deterministically. All other fs/promises behavior is
// the real implementation, so the temporary files are genuinely written first.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(async () => { throw new Error("simulated rename failure"); }) };
});

const printingId = "20000000-0000-4000-8000-000000000001";
const sourceUri = "https://cards.scryfall.io/normal/front/2/0/20000000-0000-4000-8000-000000000001.jpg";
const roots: string[] = [];

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else files.push(path);
    }
  }
  return files;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("PrintingImageCache atomic promotion cleanup", () => {
  it("removes already-written .part files when atomic promotion fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "mtg-image-promotion-"));
    roots.push(root);
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    const cache = new PrintingImageCache(root, async () =>
      new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }));
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };

    await expect(cache.fetchAndStore(request)).rejects.toThrow(/rename/i);
    expect(rename).toHaveBeenCalled();

    // The image and manifest temporary files were written, then removed; neither
    // a .part file nor a committed image/manifest may survive the failed promotion.
    const files = await listFiles(root);
    expect(files.filter(path => path.endsWith(".part"))).toEqual([]);
    expect(files.filter(path => !path.endsWith(".part"))).toEqual([]);
  });
});
