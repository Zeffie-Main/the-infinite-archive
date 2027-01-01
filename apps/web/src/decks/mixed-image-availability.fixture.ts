/**
 * Two faces of one printing: the front has a normal scan only, the back also
 * has a cached small scan. Every view that picks an image size is asserted
 * against one of these faces so a missing small scan cannot be requested.
 */
export const mixedImageAvailability = {
  printingId: "30000000-0000-4000-8000-000000000099",
  faces: [
    {
      faceIndex: 0,
      normalUri: { state: "known", value: "/fixture/mixed-normal-front.png" },
      smallUri: { state: "unknown", reason: "fixture-missing" },
      smallImage: false,
    },
    {
      faceIndex: 1,
      normalUri: { state: "known", value: "/fixture/mixed-normal-back.png" },
      smallUri: { state: "known", value: "/fixture/mixed-small-back.png" },
      smallImage: true,
    },
  ],
} as const;
