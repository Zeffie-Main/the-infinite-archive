import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";

export interface GzipJsonLine {
  lineNumber: number;
  text: string;
}

export interface ReadGzipJsonLinesOptions {
  maximumLineBytes?: number;
  maximumUncompressedBytes?: number;
  signal?: AbortSignal;
  onCompressedBytes?: (bytesRead: number) => void;
}

export async function* readGzipJsonLines(
  path: string,
  options: ReadGzipJsonLinesOptions = {},
): AsyncGenerator<GzipJsonLine> {
  const maximumLineBytes = options.maximumLineBytes ?? 4 * 1024 * 1024;
  const maximumUncompressedBytes = options.maximumUncompressedBytes ?? 8 * 1024 * 1024 * 1024;
  const input = createReadStream(path);
  const gunzip = createGunzip();
  const stream = input.pipe(gunzip);
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let uncompressedBytes = 0;
  let lineNumber = 0;

  const stop = () => {
    const reason = options.signal?.reason;
    stream.destroy(reason instanceof Error ? reason : new Error("Catalog read aborted."));
  };
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    for await (const value of stream) {
      options.signal?.throwIfAborted();
      options.onCompressedBytes?.(input.bytesRead);
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
      uncompressedBytes += chunk.length;
      if (uncompressedBytes > maximumUncompressedBytes) {
        throw new Error("Catalog JSONL exceeded the configured uncompressed size limit.");
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      let newline = pending.indexOf(0x0a);
      while (newline >= 0) {
        let line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
        if (line.length > maximumLineBytes) {
          throw new Error(`Catalog line ${lineNumber + 1} exceeds the configured size limit.`);
        }
        lineNumber += 1;
        if (line.length > 0) yield { lineNumber, text: line.toString("utf8") };
        newline = pending.indexOf(0x0a);
      }

      if (pending.length > maximumLineBytes) {
        throw new Error(`Catalog line ${lineNumber + 1} exceeds the configured size limit.`);
      }
    }

    if (pending.length > 0) {
      if (pending.length > maximumLineBytes) {
        throw new Error(`Catalog line ${lineNumber + 1} exceeds the configured size limit.`);
      }
      lineNumber += 1;
      yield { lineNumber, text: pending.toString("utf8") };
    }
  } finally {
    options.signal?.removeEventListener("abort", stop);
    input.destroy();
    gunzip.destroy();
  }
}
