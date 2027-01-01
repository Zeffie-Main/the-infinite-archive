import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBudgets, parseArgs, summarize } from "./perf-cold-start.mjs";

test("perf cold start defaults to three runs on port 4320", () => {
  assert.deepEqual(parseArgs([]), { runs: 3, port: 4320 });
});

test("perf cold start accepts --runs and --port", () => {
  assert.deepEqual(parseArgs(["--runs", "2", "--port", "4400"]), { runs: 2, port: 4400 });
});

test("perf cold start rejects an invalid --runs", () => {
  assert.throws(() => parseArgs(["--runs", "0"]), /--runs/);
  assert.throws(() => parseArgs(["--runs", "abc"]), /--runs/);
});

test("summarize reports milestones and the slowest request for two fake runs", () => {
  const rows = summarize([
    {
      kind: "deck",
      label: "deck-cold-1",
      dom: { milestones: { name: 120.4, card: 450.6 } },
      requests: [
        { path: "/api/decks/x", start: 1, end: 1.25 },
        { path: "/api/decks", start: 0, end: 0.1 },
      ],
    },
    {
      kind: "precon",
      label: "precon-cold-1",
      dom: { milestones: { name: 200, card: 300.2 } },
      requests: [{ path: "/api/precons/y", start: 2, end: 2.5 }],
    },
  ]);
  assert.deepEqual(rows, [
    { kind: "deck", label: "deck-cold-1", nameMs: 120, cardMs: 451, slowestPath: "/api/decks/x", slowestMs: 250 },
    {
      kind: "precon",
      label: "precon-cold-1",
      nameMs: 200,
      cardMs: 300,
      slowestPath: "/api/precons/y",
      slowestMs: 500,
    },
  ]);
});

test("checkBudgets passes fast deck and precon runs", () => {
  const runs = [
    { kind: "deck", launch: 1000, t0: 2500, dom: { milestones: { card: 400 } } },
    { kind: "precon", launch: 1000, t0: 2500, dom: { milestones: { card: 300 } } },
  ];
  assert.deepEqual(checkBudgets(runs), []);
});

test("checkBudgets flags a slow median first card for deck", () => {
  const runs = [
    { kind: "deck", launch: 1000, t0: 2500, dom: { milestones: { card: 1400 } } },
    { kind: "deck", launch: 1000, t0: 2500, dom: { milestones: { card: 1600 } } },
  ];
  const violations = checkBudgets(runs);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /first card/u);
});

test("checkBudgets flags a slow median API ready for precon", () => {
  const runs = [
    { kind: "precon", launch: 1000, t0: 7000, dom: { milestones: { card: 300 } } },
    { kind: "precon", launch: 1000, t0: 7000, dom: { milestones: { card: 300 } } },
  ];
  const violations = checkBudgets(runs);
  assert.equal(violations.length, 1);
  assert.match(violations[0], /API ready/u);
});
