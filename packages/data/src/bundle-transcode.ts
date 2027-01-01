// Streaming hash-checked transcoding shared by the installer's bundled first-run
// catalog and bundled deck-builder data (#901, #2286).
import { createHash, type Hash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Passes bytes through, hashing them and refusing more than `limit`. */
export function measure(hash: Hash, limit: number) {
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) return done(new Error("Bundled card data file is larger than its manifest"));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  return { stream, bytes: () => bytes };
}

export async function transcode(
  from: string,
  to: string,
  codec: Transform,
  { inputLimit, outputLimit }: { inputLimit: number; outputLimit: number },
  signal?: AbortSignal,
) {
  const input = createHash("sha256");
  const output = createHash("sha256");
  const [reading, writing] = [measure(input, inputLimit), measure(output, outputLimit)];
  await pipeline(
    createReadStream(from),
    reading.stream,
    codec,
    writing.stream,
    createWriteStream(to, { flags: "wx" }),
    ...(signal ? [{ signal }] : []),
  );
  return {
    inputSha256: input.digest("hex"),
    inputSize: reading.bytes(),
    outputSha256: output.digest("hex"),
    outputSize: writing.bytes(),
  };
}
