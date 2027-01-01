import { describe, expect, it } from "vitest";
import { cardImageSource, faceImageSize, localImageSource } from "./image-source.js";

describe("localImageSource", () => {
  it("builds the guarded route from exact printing, face, and size identity", () => {
    expect(localImageSource("20000000-0000-4000-8000-000000000001", -1, "small")).toBe(
      "/api/images/20000000-0000-4000-8000-000000000001/-1/small",
    );
    expect(localImageSource("20000000-0000-4000-8000-000000000001", 0, "normal")).toBe(
      "/api/images/20000000-0000-4000-8000-000000000001/0/normal",
    );
  });

  it("encodes the printing identifier so it can never introduce a path", () => {
    expect(localImageSource("..%2Fetc", 1, "small")).toBe("/api/images/..%252Fetc/1/small");
  });
});

describe("faceImageSize", () => {
  it("requests small only for a face with a known, valued small scan", () => {
    expect(faceImageSize({ smallUri: { state: "known", value: "/api/small.jpg" } })).toBe("small");
    expect(faceImageSize({ smallUri: { state: "unknown", reason: "not-in-source" } })).toBe("normal");
    expect(faceImageSize({})).toBe("normal");
  });
});

describe("cardImageSource", () => {
  it("prefers the verified local cache route when the payload carries exact identity", () => {
    expect(
      cardImageSource({
        imageUri: "https://cards.scryfall.io/normal/fixture.jpg",
        printingId: "20000000-0000-4000-8000-000000000001",
        imageFace: -1,
        imageSize: "normal",
      }),
    ).toBe("/api/images/20000000-0000-4000-8000-000000000001/-1/normal");
  });

  it("asks for the size the view needs over the size in the payload", () => {
    const item = {
      imageUri: "https://cards.scryfall.io/small/fixture.jpg",
      printingId: "20000000-0000-4000-8000-000000000001",
      imageFace: -1,
      imageSize: "small",
    } as const;
    expect(cardImageSource(item, "normal")).toBe("/api/images/20000000-0000-4000-8000-000000000001/-1/normal");
    expect(cardImageSource(item)).toBe("/api/images/20000000-0000-4000-8000-000000000001/-1/small");
  });

  it("keeps the provider URI for payloads without exact identity and returns none without an image", () => {
    expect(cardImageSource({ imageUri: "https://cards.scryfall.io/small/old.jpg" })).toBe(
      "https://cards.scryfall.io/small/old.jpg",
    );
    expect(cardImageSource({})).toBeUndefined();
    expect(
      cardImageSource({
        imageUri: "https://cards.scryfall.io/small/x.jpg",
        printingId: "20000000-0000-4000-8000-000000000001",
      }),
    ).toBe("https://cards.scryfall.io/small/x.jpg");
  });
});
