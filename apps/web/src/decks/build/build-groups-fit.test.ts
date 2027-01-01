import { expect, it } from "vitest";
import { fitBuildColumns, widestRow } from "./build-groups-fit.js";

it("widens the columns to fill the available flow without changing which groups wrap", () => {
  const groups = [1, 2, 1, 1, 1];
  expect(fitBuildColumns(1920, groups, 10, 220)).toEqual({ columnWidth: 269, flowWidth: 1664 });
  expect(fitBuildColumns(1280, groups, 10, 220)).toEqual({ columnWidth: 248, flowWidth: 1280 });
  expect(fitBuildColumns(800, groups, 10, 220)).toEqual({ columnWidth: 260, flowWidth: 800 });
});

it("fits more columns at a small card size and fewer at a large one, never past the picture's own width", () => {
  const groups = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  expect(fitBuildColumns(1664, groups, 10, 140)).toEqual({ columnWidth: 142, flowWidth: 1662 });
  expect(fitBuildColumns(1664, groups, 10, 340)).toEqual({ columnWidth: 408, flowWidth: 1662 });
  expect(fitBuildColumns(1664, [1], 10, 340)).toEqual({ columnWidth: 488, flowWidth: 488 });
});

it("caps sparse rows and handles oversized groups, a narrow flow, and an empty or hidden canvas", () => {
  expect(fitBuildColumns(1664, [1, 1], 10, 220)).toEqual({ columnWidth: 320, flowWidth: 650 });
  expect(fitBuildColumns(700, [4, 1], 10, 220)).toEqual({ columnWidth: 226, flowWidth: 698 });
  expect(fitBuildColumns(180, [1, 4], 10, 220)).toEqual({ columnWidth: 180, flowWidth: 180 });
  expect(fitBuildColumns(700, [], 10, 220)).toBeUndefined();
  expect(fitBuildColumns(0, [1], 10, 220)).toBeUndefined();
});

it("measures the widest wrapped row and ignores an empty flow", () => {
  expect(
    widestRow([
      { left: 0, width: 200, top: 0 },
      { left: 210, width: 300, top: 0 },
      { left: 0, width: 400, top: 80 },
    ]),
  ).toBe(510);
  expect(
    widestRow([
      { left: 0, width: 600, top: 0 },
      { left: 0, width: 100, top: 90 },
    ]),
  ).toBe(600);
  expect(widestRow([])).toBe(0);
});
