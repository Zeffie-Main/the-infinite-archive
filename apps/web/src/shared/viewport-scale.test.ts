import { expect, test } from "vitest";
import { viewportScale } from "./viewport-scale.js";

test("scales only the desktop fit-to-width range", () => {
  expect([320, 390, 760, 767, 768, 1000, 1279, 1280, 1440].map(viewportScale)).toEqual([
    1,
    1,
    1,
    1,
    0.6,
    1000 / 1280,
    1279 / 1280,
    1,
    1,
  ]);
});
