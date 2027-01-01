// The installer's prebuilt card database (#901): the machine-independent first-run
// projection (catalog, empty user template, receipt) as gzip files plus a hash
// manifest. Nothing here seals files or touches the data folder; the app's own
// first-run initialize and activate path does that on the user's PC.
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGunzip, createGzip } from "node:zlib";
import { z } from "zod";
import { CURRENT_SCHEMA_VERSION } from "../src/migrations.js";
import { scryfallBulkItemSchema } from "../src/scryfall-client.js";
import { transcode } from "../src/bundle-transcode.js";
import {
  type FirstRunConversion,
  firstRunConversionSchema,
  productionConversionManifest,
} from "./catalog-production-conversion.js";

export { measure, transcode } from "../src/bundle-transcode.js";

export const bundledCatalogFormat = "mtg-tool-bundled-catalog-v1";
export const bundledCatalogManifestFile = "manifest.json";
const components = { catalog: "legacy-catalog.sqlite", user: "user.sqlite" } as const;
const sha = z.string().regex(/^[0-9a-f]{64}$/u);
const size = z.number().int().positive().safe();
const componentFile = z.strictObject({ sha256: sha, size, compressedSha256: sha, compressedSize: size });
export const bundledCatalogManifestSchema = z.strictObject({
  format: z.literal(bundledCatalogFormat),
  /** The catalog schema the projection was built for; a different app schema refuses it. */
  catalogSchemaVersion: z.number().int().positive(),
  builtAt: z.iso.datetime({ offset: true }),
  /** The Scryfall archive the projection came from; seeds the store's refresh template. */
  archiveSha256: sha,
  bulkItem: scryfallBulkItemSchema,
  conversion: firstRunConversionSchema,
  files: z.strictObject({ catalog: componentFile, user: componentFile }),
});
export type BundledCatalogManifest = z.infer<typeof bundledCatalogManifestSchema>;

const compressedName = (name: string) => `${name}.gz`;

/**
 * Packs a fresh `prepareFirstRunConversion` directory into `output`, which must
 * not exist. Build time only: the bytes it reads were just produced on this PC.
 */
export async function packBundledCatalog(options: {
  conversionDirectory: string;
  conversion: FirstRunConversion;
  bulkItem: z.infer<typeof scryfallBulkItemSchema>;
  archiveSha256: string;
  output: string;
  now?: Date;
}): Promise<BundledCatalogManifest> {
  const { conversion, conversionDirectory, output } = options;
  await mkdir(output);
  const files = {} as BundledCatalogManifest["files"];
  for (const key of ["catalog", "user"] as const) {
    const name = components[key];
    const source = join(conversionDirectory, name);
    const target = join(output, compressedName(name));
    const unlimited = { inputLimit: Number.MAX_SAFE_INTEGER, outputLimit: Number.MAX_SAFE_INTEGER };
    const result = await transcode(source, target, createGzip({ level: 9 }), unlimited);
    files[key] = {
      sha256: result.inputSha256,
      size: result.inputSize,
      compressedSha256: result.outputSha256,
      compressedSize: result.outputSize,
    };
  }
  const manifest = bundledCatalogManifestSchema.parse({
    format: bundledCatalogFormat,
    catalogSchemaVersion: CURRENT_SCHEMA_VERSION,
    builtAt: (options.now ?? new Date()).toISOString(),
    archiveSha256: options.archiveSha256,
    bulkItem: options.bulkItem,
    conversion,
    files,
  });
  assertManifestConsistent(manifest);
  await writeFile(join(output, bundledCatalogManifestFile), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return manifest;
}

function assertManifestConsistent(manifest: BundledCatalogManifest) {
  assert.equal(
    manifest.catalogSchemaVersion,
    CURRENT_SCHEMA_VERSION,
    "The bundled card data was built for a different catalog schema",
  );
  for (const key of ["catalog", "user"] as const) {
    const receipt = manifest.conversion[key];
    assert.equal(receipt.file, components[key], "Bundled card data receipt names a different file");
    assert.equal(receipt.sha256, manifest.files[key].sha256, "Bundled card data receipt differs from its manifest");
    assert.equal(receipt.sizeBytes, manifest.files[key].size, "Bundled card data receipt differs from its manifest");
  }
}

/** Reads and cross-checks the manifest and the compressed file sizes; hashes are checked while unpacking. */
export async function readBundledCatalog(directory: string): Promise<BundledCatalogManifest> {
  const manifest = bundledCatalogManifestSchema.parse(
    JSON.parse(await readFile(join(directory, bundledCatalogManifestFile), "utf8")),
  );
  assertManifestConsistent(manifest);
  for (const key of ["catalog", "user"] as const) {
    const info = await stat(join(directory, compressedName(components[key])));
    assert(info.isFile(), "A bundled card data file is missing");
    assert.equal(info.size, manifest.files[key].compressedSize, "A bundled card data file has the wrong size");
  }
  return manifest;
}

/**
 * Verifies and decompresses the bundle into `destination` (created here, never
 * replaced), leaving the same files `prepareFirstRunConversion` would have. The
 * caller owns removal of `destination` on failure.
 */
export async function unpackBundledCatalog(
  directory: string,
  destination: string,
  signal?: AbortSignal,
): Promise<FirstRunConversion> {
  const manifest = await readBundledCatalog(directory);
  await mkdir(destination);
  for (const key of ["catalog", "user"] as const) {
    const name = components[key];
    const expected = manifest.files[key];
    const result = await transcode(
      join(directory, compressedName(name)),
      join(destination, name),
      createGunzip(),
      { inputLimit: expected.compressedSize, outputLimit: expected.size },
      signal,
    );
    assert.equal(result.inputSha256, expected.compressedSha256, "A bundled card data file failed its hash check");
    assert.equal(result.outputSha256, expected.sha256, "A bundled card data file unpacked to different bytes");
    assert.equal(result.outputSize, expected.size, "A bundled card data file unpacked to the wrong size");
  }
  await writeFile(join(destination, productionConversionManifest), `${JSON.stringify(manifest.conversion)}\n`, {
    flag: "wx",
  });
  return manifest.conversion;
}
