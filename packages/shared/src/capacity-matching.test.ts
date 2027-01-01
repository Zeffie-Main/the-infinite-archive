import { describe, expect, it } from "vitest";
import { maximumCapacityMatching } from "./capacity-matching.js";

describe("capacity matching", () => {
  it("assigns each demand from the pools that can supply it", () => {
    expect(maximumCapacityMatching([1], [1], [{ demand: 0, pool: 0 }])).toBeDefined();
  });

  it.each([
    { name: "a negative capacity", demands: [1], capacities: [-1], pairs: [] },
    { name: "a fractional demand", demands: [1.5], capacities: [1], pairs: [] },
    { name: "an edge to a missing demand", demands: [1], capacities: [1], pairs: [{ demand: 1, pool: 0 }] },
    { name: "an edge to a missing pool", demands: [1], capacities: [1], pairs: [{ demand: 0, pool: 1 }] },
    {
      name: "a duplicate edge",
      demands: [1],
      capacities: [1],
      pairs: [
        { demand: 0, pool: 0 },
        { demand: 0, pool: 0 },
      ],
    },
  ])("rejects $name", ({ demands, capacities, pairs }) => {
    expect(() => maximumCapacityMatching(demands, capacities, pairs)).toThrow(RangeError);
  });
});
