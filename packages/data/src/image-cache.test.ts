import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrintingImageCache, setSymbolCacheDirectory } from "./image-cache.js";

const commitGate = vi.hoisted(() => ({
  afterImageCommit: undefined as (() => Promise<void>) | undefined,
  renameFailure: undefined as ((from: string, to: string) => Error | undefined) | undefined,
}));

// Pause a store between its image and manifest renames so a read can land exactly
// in that window; every other filesystem call is the real implementation.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const failure = commitGate.renameFailure?.(from, to);
      if (failure) throw failure;
      await actual.rename(from, to);
      if (to.endsWith(".img") && commitGate.afterImageCommit) await commitGate.afterImageCommit();
    },
  };
});

const printingId = "20000000-0000-4000-8000-000000000001";
const sourceUri = "https://cards.scryfall.io/normal/front/2/0/20000000-0000-4000-8000-000000000001.jpg?1700000000";
const roots: string[] = [];

async function makeCache(fetcher?: typeof fetch, maxBytes?: number): Promise<PrintingImageCache> {
  const root = await mkdtemp(join(tmpdir(), "mtg-image-cache-"));
  roots.push(root);
  return new PrintingImageCache(root, fetcher, maxBytes);
}

afterEach(async () => {
  commitGate.renameFailure = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("PrintingImageCache", () => {
  it("removes one saved version with its manifest and reports its bytes", async () => {
    const jpeg = () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } });
    const cache = await makeCache((async () => jpeg()) as typeof fetch);
    const small = { printingId, faceIndex: -1, size: "small" as const, sourceUri };
    const normal = { ...small, size: "normal" as const };
    await cache.fetchAndStore(small);
    await cache.fetchAndStore(normal);
    expect(await cache.has(small)).toBe(true);
    expect(await cache.removePicture(small)).toBe(4);
    expect(await cache.has(small)).toBe(false);
    expect(await cache.read(small)).toBeUndefined();
    expect(await cache.has(normal)).toBe(true);
    expect(await cache.removePicture(small)).toBe(0);
  });

  it("does not remove a picture while its fetch is in flight", async () => {
    let resolveResponse!: (response: Response) => void;
    const fetcher = vi.fn(
      (_input: string | URL | Request, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    const cache = await makeCache(fetcher as unknown as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    const pending = cache.fetchAndStore(request);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(await cache.removePicture(request)).toBe(0);
    resolveResponse(
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } }),
    );
    await pending;
    expect(await cache.has(request)).toBe(true);
  });

  it("removes the superseded files when a printing face's source URI changes", async () => {
    const jpeg = () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } });
    const cache = await makeCache((async () => jpeg()) as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    await cache.fetchAndStore(request);
    const next = { ...request, sourceUri: `${sourceUri}&new=1` };
    await cache.fetchAndStore(next);
    expect(await cache.read(request)).toBeUndefined();
    expect(await cache.read(next)).toBeDefined();
    const files = await readdir(roots[roots.length - 1]!, { recursive: true });
    expect(files.filter((name) => name.endsWith(".img") || name.endsWith(".json"))).toHaveLength(2);
  });

  it("evicts the oldest images over the byte budget but never the one just stored", async () => {
    const jpeg = () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } });
    const cache = await makeCache((async () => jpeg()) as typeof fetch, 10);
    const ids = [1, 2, 3].map((n) => `20000000-0000-4000-8000-00000000000${n}`);
    const requests = ids.map((id) => ({
      printingId: id,
      faceIndex: -1,
      size: "small" as const,
      sourceUri: sourceUri.replace(printingId, id),
    }));
    const root = roots[roots.length - 1]!;
    await cache.fetchAndStore(requests[0]!);
    await cache.fetchAndStore(requests[1]!);
    for (const file of (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".img"))) {
      const when = new Date(2020, 0, file.includes(ids[0]!) ? 1 : 2);
      await utimes(join(root, file), when, when);
    }
    await cache.fetchAndStore(requests[2]!);
    const survivors = await Promise.all(requests.map((request) => cache.read(request)));
    expect(survivors.map(Boolean)).toEqual([false, true, true]);
    expect(survivors[2]).toBeDefined();
  });

  it("keeps a single image that alone exceeds the budget", async () => {
    const cache = await makeCache(
      (async () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          headers: { "content-type": "image/jpeg" },
        })) as typeof fetch,
      1,
    );
    const request = { printingId, faceIndex: -1, size: "small" as const, sourceUri };
    await cache.fetchAndStore(request);
    expect(await cache.read(request)).toBeDefined();
  });

  it("stores a bounded image atomically and reads it by exact printing, face, size, and source", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const fetcher = vi.fn(async () => new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };

    const stored = await cache.fetchAndStore(request);
    const loaded = await cache.read(request);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(stored.sha256).toBe("32461d5bd1773012acef0ba15636752949bd7c2ce50f9172159d9f56cf0dd9af");
    expect(loaded?.bytes).toEqual(bytes);
    expect(loaded?.contentType).toBe("image/jpeg");
    expect(await cache.read({ ...request, faceIndex: 0 })).toBeUndefined();
    expect(await cache.read({ ...request, size: "small" })).toBeUndefined();
    expect(await cache.read({ ...request, sourceUri: `${sourceUri}&new=1` })).toBeUndefined();
  });

  it("deduplicates simultaneous requests for the same exact image", async () => {
    let resolveResponse!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: 1, size: "small" as const, sourceUri };
    const first = cache.fetchAndStore(request);
    const second = cache.fetchAndStore(request);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    resolveResponse(
      new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]), { headers: { "content-type": "image/png" } }),
    );
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not let one consumer's abort cancel a shared in-flight fetch", async () => {
    let resolveResponse!: (response: Response) => void;
    let receivedSignal: AbortSignal | undefined;
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      });
    });
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };

    const firstController = new AbortController();
    const first = cache.fetchAndStore(request, { signal: firstController.signal });
    const second = cache.fetchAndStore(request);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));

    firstController.abort();
    await expect(first).rejects.toThrow(/aborted/i);
    expect(receivedSignal?.aborted).toBe(false);

    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    resolveResponse(new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } }));
    await expect(second).resolves.toMatchObject({ byteLength: 4 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("aborts the provider fetch once the last consumer has left", async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetcher = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    });
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    const controller = new AbortController();
    const pending = cache.fetchAndStore(request, { signal: controller.signal });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    await vi.waitFor(() => expect(receivedSignal?.aborted).toBe(true));
  });

  it("rejects non-Scryfall URLs, unsupported bodies, HTTP errors, and corrupt cache entries", async () => {
    const fetcher = vi.fn(async () => new Response("not an image", { headers: { "content-type": "text/html" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "small" as const, sourceUri };
    await expect(cache.fetchAndStore({ ...request, sourceUri: "https://example.com/image.jpg" })).rejects.toThrow(
      "approved Scryfall",
    );
    await expect(cache.fetchAndStore(request)).rejects.toThrow("unsupported content type");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const mislabeled = await makeCache(
      async () => new Response("not really an image", { headers: { "content-type": "image/jpeg" } }),
    );
    await expect(mislabeled.fetchAndStore(request)).rejects.toThrow("do not match");
    const unavailable = await makeCache(async () => new Response("", { status: 503 }));
    await expect(unavailable.fetchAndStore(request)).rejects.toThrow("HTTP 503");

    const validCache = await makeCache(
      async () =>
        new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]), {
          headers: { "content-type": "image/png" },
        }),
    );
    await validCache.fetchAndStore(request);
    const root = roots.at(-1)!;
    const versionDir = join(root, "v1", printingId, "front", "small");
    const files = await readdir(versionDir);
    await writeFile(join(versionDir, files.find((name) => name.endsWith(".img"))!), "changed");
    await expect(validCache.read(request)).resolves.toBeUndefined();
  });

  it("does not leave partial files when the response exceeds its resolution limit", async () => {
    const fetcher = vi.fn(
      async () => new Response(new Uint8Array(4 * 1024 * 1024 + 1), { headers: { "content-type": "image/jpeg" } }),
    );
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "small" as const, sourceUri };
    await expect(cache.fetchAndStore(request)).rejects.toThrow("size limit");
    expect(await cache.read(request)).toBeUndefined();
    const root = roots.at(-1)!;
    await expect(readFile(join(root, "v1", printingId, "front", "small"))).rejects.toThrow();
  });

  it("honors cancellation before requesting and refuses invalid identifiers", async () => {
    const fetcher = vi.fn();
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    const controller = new AbortController();
    controller.abort();
    await expect(cache.fetchAndStore(request, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    await expect(cache.read({ ...request, printingId: "../../escape" })).rejects.toThrow("valid printing UUID");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("leaves no orphan temporary files after an aborted fetch or a provider failure", async () => {
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };

    // Abort while the provider fetch is still in-flight (the fetch never settles,
    // so the cache aborts it only once the last consumer leaves).
    const aborting = await makeCache(() => new Promise<Response>(() => undefined));
    const controller = new AbortController();
    const pending = aborting.fetchAndStore(request, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    expect((await listCacheFiles(roots.at(-1)!)).filter((path) => path.endsWith(".part"))).toEqual([]);

    // Provider failure before any bytes are stored must leave nothing behind.
    const failing = await makeCache(async () => new Response("", { status: 503 }));
    await expect(failing.fetchAndStore(request)).rejects.toThrow(/503/);
    expect((await listCacheFiles(roots.at(-1)!)).filter((path) => path.endsWith(".part"))).toEqual([]);
  });

  it("keeps an image a read lands on between a refresh's two renames", async () => {
    const oldBytes = new TextEncoder().encode("<svg>old</svg>");
    const newBytes = new TextEncoder().encode("<svg>new</svg>");
    const setCode = "trk";
    const symbolSourceUri = "https://svgs.scryfall.io/sets/trk.svg?1796014800";
    const fetcher = vi.fn(async () => new Response(newBytes, { headers: { "content-type": "image/svg+xml" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const root = roots.at(-1)!;
    const base = join(
      setSymbolCacheDirectory(root, setCode),
      createHash("sha256").update(symbolSourceUri).digest("hex").slice(0, 24),
    );
    await mkdir(dirname(base), { recursive: true });
    await writeFile(`${base}.img`, oldBytes);
    await writeFile(
      `${base}.json`,
      JSON.stringify({
        formatVersion: 1,
        setCode,
        sourceUri: symbolSourceUri,
        contentType: "image/svg+xml",
        sha256: createHash("sha256").update(oldBytes).digest("hex"),
        byteLength: oldBytes.byteLength,
        fetchedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    let releaseManifestRename!: () => void;
    const manifestRenameGate = new Promise<void>((resolve) => {
      releaseManifestRename = resolve;
    });
    let imageRenamed!: () => void;
    const imageCommitStarted = new Promise<void>((resolve) => {
      imageRenamed = resolve;
    });
    commitGate.afterImageCommit = async () => {
      imageRenamed();
      await manifestRenameGate;
    };
    try {
      const refresh = cache.revalidateSetSymbol({ setCode });
      await imageCommitStarted;
      const reading = cache.readSetSymbol({ setCode });
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseManifestRename();
      const seen = await reading;
      expect(seen).toBeDefined();
      expect([oldBytes, newBytes].map((bytes) => Buffer.from(bytes).toString("hex"))).toContain(
        Buffer.from(seen!.bytes).toString("hex"),
      );
      expect(await readFile(`${base}.img`)).toEqual(Buffer.from(newBytes));
      await refresh;
      expect((await cache.readSetSymbol({ setCode }))?.bytes).toEqual(newBytes);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      commitGate.afterImageCommit = undefined;
    }
  });

  it("retries a rename that fails once with EPERM and stores the new set symbol", async () => {
    const bytes = new TextEncoder().encode("<svg>fresh</svg>");
    const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/svg+xml" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const setCode = "trk";
    let failed = false;
    commitGate.renameFailure = () => {
      if (failed) return undefined;
      failed = true;
      return Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    };

    const stored = await cache.fetchAndStoreSetSymbol({ setCode });

    expect(stored.bytes).toEqual(bytes);
    expect((await cache.readSetSymbol({ setCode }))?.bytes).toEqual(bytes);
    const files = await listCacheFiles(roots.at(-1)!);
    expect(files.filter((path) => path.endsWith(".part"))).toEqual([]);
    expect(files.some((path) => path.endsWith(".img"))).toBe(true);
    expect(files.some((path) => path.endsWith(".json"))).toBe(true);
  });

  it("rejects and removes .part files when a rename keeps failing", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    commitGate.renameFailure = () =>
      Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    await expect(cache.fetchAndStore(request)).rejects.toMatchObject({ code: "EPERM" });
    const files = await listCacheFiles(roots.at(-1)!);
    expect(files.filter((path) => path.endsWith(".part"))).toEqual([]);
    expect(files.filter((path) => path.endsWith(".img") || path.endsWith(".json"))).toEqual([]);
    expect(await cache.read(request)).toBeUndefined();
  });

  it("keeps the previous verified set symbol when the manifest-only rename keeps failing", async () => {
    const bytes = new TextEncoder().encode("<svg>same</svg>");
    const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/svg+xml" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const setCode = "trk";
    await cache.fetchAndStoreSetSymbol({ setCode });
    const manifestPath = (await listCacheFiles(roots.at(-1)!)).find((path) => path.endsWith(".json"))!;
    const manifestBefore = await readFile(manifestPath, "utf8");
    commitGate.renameFailure = (_from, to) =>
      to.endsWith(".json")
        ? Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" })
        : undefined;
    await expect(cache.revalidateSetSymbol({ setCode })).rejects.toMatchObject({ code: "EPERM" });
    expect((await listCacheFiles(roots.at(-1)!)).filter((path) => path.endsWith(".part"))).toEqual([]);
    expect(await readFile(manifestPath, "utf8")).toBe(manifestBefore);
    expect((await cache.readSetSymbol({ setCode }))?.bytes).toEqual(bytes);
  });

  it("still deletes and refetches an image that does not match an unchanged manifest", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/jpeg" } }));
    const cache = await makeCache(fetcher as typeof fetch);
    const request = { printingId, faceIndex: -1, size: "normal" as const, sourceUri };
    await cache.fetchAndStore(request);
    const directory = join(roots.at(-1)!, "v1", printingId, "front", "normal");
    const imageName = (await readdir(directory)).find((name) => name.endsWith(".img"))!;
    await writeFile(join(directory, imageName), new Uint8Array([1, 2, 3, 4]));

    await expect(cache.read(request)).resolves.toBeUndefined();
    expect(await readdir(directory)).toEqual([]);

    const refetched = await cache.fetchAndStore(request);
    expect(refetched.bytes).toEqual(bytes);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

async function listCacheFiles(root: string): Promise<string[]> {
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
