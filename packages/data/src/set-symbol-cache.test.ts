import catalogSymbols from "./set-symbol-catalog.json";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SET_SYMBOL_BYTES, PrintingImageCache, setSymbolUri } from "./image-cache.js";

const svg =
  '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>';
const roots: string[] = [];

async function makeCache(fetcher?: typeof fetch, maxBytes?: number): Promise<PrintingImageCache> {
  const root = await mkdtemp(join(tmpdir(), "mtg-set-symbol-cache-"));
  roots.push(root);
  return new PrintingImageCache(root, fetcher, maxBytes);
}

function svgFetcher(body = svg): typeof fetch {
  return (async () => new Response(body, { headers: { "content-type": "image/svg+xml" } })) as typeof fetch;
}

async function setSymbolManifestPath(setCode: string): Promise<string> {
  const directory = join(roots.at(-1)!, "v1", "sets", `set-${setCode}`);
  const files = await readdir(directory);
  return join(directory, files.find((name) => name.endsWith(".json"))!);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("resolves catalog set codes to their sourced icons", () => {
  const mismatches = Object.entries(catalogSymbols).flatMap(([code, expected]) => {
    if (expected === null) return [];
    const actual = new URL(setSymbolUri(code)).pathname
      .split("/")
      .at(-1)!
      .replace(/\.svg$/, "");
    return actual === expected ? [] : [`${code}: expected ${expected}, got ${actual}`];
  });
  expect(mismatches, mismatches.join("\n")).toEqual([]);
});

describe("PrintingImageCache set symbols", () => {
  it("stores and reads one exact Scryfall SVG with a verified manifest", async () => {
    const fetcher = vi.fn(svgFetcher());
    const cache = await makeCache(fetcher as typeof fetch);
    const stored = await cache.fetchAndStoreSetSymbol({ setCode: "CMR" });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://svgs.scryfall.io/sets/cmr.svg?1796014800");
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      headers: { accept: "image/svg+xml" },
      redirect: "error",
    });
    expect(stored).toMatchObject({
      setCode: "cmr",
      contentType: "image/svg+xml",
      sha256: createHash("sha256").update(svg).digest("hex"),
      byteLength: Buffer.byteLength(svg),
    });
    expect(stored.bytes).toEqual(new Uint8Array(Buffer.from(svg)));

    const read = await cache.readSetSymbol({ setCode: "cmr" });
    expect(read?.bytes).toEqual(stored.bytes);
    expect(await cache.readSetSymbol({ setCode: "ice" })).toBeUndefined();

    const directory = join(roots.at(-1)!, "v1", "sets", "set-cmr");
    const files = await readdir(directory);
    expect(files).toHaveLength(2);
    const manifest = JSON.parse(await readFile(join(directory, files.find((name) => name.endsWith(".json"))!), "utf8"));
    expect(manifest).toEqual({
      formatVersion: 1,
      setCode: "cmr",
      sourceUri: "https://svgs.scryfall.io/sets/cmr.svg?1796014800",
      contentType: "image/svg+xml",
      sha256: stored.sha256,
      byteLength: stored.byteLength,
      fetchedAt: stored.fetchedAt,
    });
  });

  it("requests the sourced icon of a set whose symbol lives under another set", async () => {
    const fetcher = vi.fn(svgFetcher());
    const cache = await makeCache(fetcher as typeof fetch);

    for (const [setCode, iconCode] of [
      ["GK1", "grn"],
      ["GK2", "rna"],
    ] as const) {
      await cache.fetchAndStoreSetSymbol({ setCode });
      expect(fetcher).toHaveBeenLastCalledWith(
        `https://svgs.scryfall.io/sets/${iconCode}.svg?1796014800`,
        expect.anything(),
      );
      const stored = await cache.readSetSymbol({ setCode: setCode.toLowerCase() });
      expect(stored).toMatchObject({
        setCode: setCode.toLowerCase(),
        sourceUri: `https://svgs.scryfall.io/sets/${iconCode}.svg?1796014800`,
      });
      expect(await readdir(join(roots.at(-1)!, "v1", "sets", `set-${setCode.toLowerCase()}`))).toHaveLength(2);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("reports a definitive provider 404 separately from an outage", async () => {
    const missing = await makeCache((async () => new Response("", { status: 404 })) as typeof fetch);
    await expect(missing.fetchAndStoreSetSymbol({ setCode: "zzz" })).rejects.toMatchObject({
      status: 404,
      message: "Image request failed with HTTP 404.",
    });
    await expect(readdir(join(roots.at(-1)!, "v1"))).rejects.toThrow();
  });

  it("rejects non-alphanumeric codes and never requests an arbitrary host or path", async () => {
    const fetcher = vi.fn(svgFetcher());
    const cache = await makeCache(fetcher as typeof fetch);
    for (const setCode of ["../cmr", "cmr/../../etc", "https://evil.test/sets/cmr", "", "two words", "a".repeat(33)]) {
      await expect(cache.fetchAndStoreSetSymbol({ setCode })).rejects.toThrow("alphanumeric set code");
      await expect(cache.readSetSymbol({ setCode })).rejects.toThrow("alphanumeric set code");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("stores Windows-reserved codes under a prefixed directory name", async () => {
    const cache = await makeCache(svgFetcher());
    for (const setCode of ["con", "aux", "nul", "prn", "com1"]) {
      await cache.fetchAndStoreSetSymbol({ setCode });
      expect(await cache.readSetSymbol({ setCode })).toBeDefined();
      expect(await readdir(join(roots.at(-1)!, "v1", "sets", `set-${setCode}`))).toHaveLength(2);
    }
  });

  it("rejects unsupported bodies, provider errors and oversized responses", async () => {
    const html = await makeCache(
      (async () => new Response("<html></html>", { headers: { "content-type": "text/html" } })) as typeof fetch,
    );
    await expect(html.fetchAndStoreSetSymbol({ setCode: "cmr" })).rejects.toThrow("unsupported content type");

    const mislabeled = await makeCache(
      (async () => new Response("<html></html>", { headers: { "content-type": "image/svg+xml" } })) as typeof fetch,
    );
    await expect(mislabeled.fetchAndStoreSetSymbol({ setCode: "cmr" })).rejects.toThrow("do not match");

    const unavailable = await makeCache((async () => new Response("", { status: 503 })) as typeof fetch);
    await expect(unavailable.fetchAndStoreSetSymbol({ setCode: "cmr" })).rejects.toThrow("HTTP 503");

    const empty = await makeCache(
      (async () => new Response("", { headers: { "content-type": "image/svg+xml" } })) as typeof fetch,
    );
    await expect(empty.fetchAndStoreSetSymbol({ setCode: "cmr" })).rejects.toThrow("empty");

    const oversized = await makeCache(
      (async () =>
        new Response(new Uint8Array(MAX_SET_SYMBOL_BYTES + 1), {
          headers: { "content-type": "image/svg+xml" },
        })) as typeof fetch,
    );
    await expect(oversized.fetchAndStoreSetSymbol({ setCode: "cmr" })).rejects.toThrow("size limit");
    for (const root of roots) {
      const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
      expect(files.filter((name) => name.endsWith(".part") || name.endsWith(".img") || name.endsWith(".json"))).toEqual(
        [],
      );
      // Validation finishes before the cache creates its directory, so a failed
      // or non-SVG fetch leaves no set-symbol path behind either.
      await expect(access(join(root, "v1", "sets"))).rejects.toThrow();
    }
  });

  it("removes a corrupt cached symbol and treats it as a miss", async () => {
    const cache = await makeCache(svgFetcher());
    await cache.fetchAndStoreSetSymbol({ setCode: "cmr" });
    const directory = join(roots.at(-1)!, "v1", "sets", "set-cmr");
    const image = (await readdir(directory)).find((name) => name.endsWith(".img"))!;
    await writeFile(join(directory, image), "changed");

    await expect(cache.readSetSymbol({ setCode: "cmr" })).resolves.toBeUndefined();
    expect(await readdir(directory)).toEqual([]);

    await cache.fetchAndStoreSetSymbol({ setCode: "cmr" });
    const manifest = (await readdir(directory)).find((name) => name.endsWith(".json"))!;
    const parsed = JSON.parse(await readFile(join(directory, manifest), "utf8"));
    await writeFile(
      join(directory, manifest),
      JSON.stringify({ ...parsed, sourceUri: "https://evil.test/sets/cmr.svg" }),
    );
    await expect(cache.readSetSymbol({ setCode: "cmr" })).resolves.toBeUndefined();
  });

  it("never evicts set symbols for the card-image byte budget", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const uri = String(input);
      return uri.includes("/sets/")
        ? new Response(svg, { headers: { "content-type": "image/svg+xml" } })
        : new Response(png, { headers: { "content-type": "image/png" } });
    });
    const cache = await makeCache(fetcher as typeof fetch, 10);
    await cache.fetchAndStoreSetSymbol({ setCode: "cmr" });
    const requests = [1, 2].map((n) => ({
      printingId: `20000000-0000-4000-8000-00000000000${n}`,
      faceIndex: -1,
      size: "small" as const,
      sourceUri: `https://cards.scryfall.io/small/front/fixture-${n}.png`,
    }));
    await cache.fetchAndStore(requests[0]!);
    await cache.fetchAndStore(requests[1]!);

    expect(await cache.readSetSymbol({ setCode: "cmr" })).toBeDefined();
    expect(await cache.read(requests[0]!)).toBeUndefined();
    expect(await cache.read(requests[1]!)).toBeDefined();
  });

  it("re-checks a cached symbol at most once per run and promotes changed provider bytes", async () => {
    const nextSvg = svg.replace('width="16" height="16"', 'width="32" height="32"');
    const fetcher = vi.fn(svgFetcher(nextSvg));
    const cache = await makeCache(fetcher as typeof fetch);
    await cache.fetchAndStoreSetSymbol({ setCode: "trk" });

    const results = await Promise.all([
      cache.revalidateSetSymbol({ setCode: "trk" }),
      cache.revalidateSetSymbol({ setCode: "trk" }),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(results.filter(Boolean)).toHaveLength(1);

    await cache.revalidateSetSymbol({ setCode: "trk" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const read = await cache.readSetSymbol({ setCode: "trk" });
    expect(read?.sha256).toBe(createHash("sha256").update(nextSvg).digest("hex"));
    expect(read?.bytes).toEqual(new Uint8Array(Buffer.from(nextSvg)));
  });

  it("refreshes only fetchedAt when a re-check returns identical provider bytes", async () => {
    const fetcher = vi.fn(svgFetcher());
    const cache = await makeCache(fetcher as typeof fetch);
    await cache.fetchAndStoreSetSymbol({ setCode: "trk" });
    const manifestPath = await setSymbolManifestPath("trk");
    const before = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, JSON.stringify({ ...before, fetchedAt: "2026-01-01T00:00:00.000Z" }));

    const refreshed = await cache.revalidateSetSymbol({ setCode: "trk" });
    const after = JSON.parse(await readFile(manifestPath, "utf8"));

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(after).toEqual({
      ...before,
      fetchedAt: refreshed?.fetchedAt,
    });
    expect(after.fetchedAt > "2026-01-01T00:00:00.000Z").toBe(true);
    const read = await cache.readSetSymbol({ setCode: "trk" });
    expect(read?.sha256).toBe(before.sha256);
    expect(read?.bytes).toEqual(new Uint8Array(Buffer.from(svg)));
  });

  it("keeps the cached symbol when a re-check fails or returns an invalid body", async () => {
    const failures = [
      () => new Response("", { status: 404 }),
      () => new Response("", { status: 502 }),
      () => new Response("<html></html>", { headers: { "content-type": "image/svg+xml" } }),
    ];
    for (const failure of failures) {
      let respond: () => Response | Promise<Response> = svgFetcher();
      const fetcher = vi.fn(async () => respond());
      const cache = await makeCache(fetcher as typeof fetch);
      await cache.fetchAndStoreSetSymbol({ setCode: "cmr" });
      const manifestPath = await setSymbolManifestPath("cmr");
      const before = JSON.parse(await readFile(manifestPath, "utf8"));

      respond = failure;
      await expect(cache.revalidateSetSymbol({ setCode: "cmr" })).rejects.toBeInstanceOf(Error);
      expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual(before);
      expect((await cache.readSetSymbol({ setCode: "cmr" }))?.bytes).toEqual(new Uint8Array(Buffer.from(svg)));

      await cache.revalidateSetSymbol({ setCode: "cmr" }).catch(() => undefined);
      expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });
});
