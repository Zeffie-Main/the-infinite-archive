import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedFiles,
  failureTail,
  inside,
  parseOptions,
  planFor,
  quickPlanFor,
  resolveBase,
  runPlan,
} from "./verify.mjs";

test("full summaries preserve every existing gate and reject narrowing", () => {
  assert.deepEqual(planFor(parseOptions(["check"])), [{ name: "check", args: ["check"] }]);
  assert.deepEqual(planFor(parseOptions(["full"])), [{ name: "full", args: ["check:full"] }]);
  assert.throws(() => parseOptions(["full", "--scope", "web"]));
  assert.throws(() => parseOptions(["check", "--fix"]));
});

test("development checks require a scope; automatic writes require explicit files", () => {
  assert.throws(() => parseOptions(["dev"]));
  assert.throws(() => parseOptions(["dev", "--scope", "unknown"]));
  assert.throws(() => parseOptions(["dev", "--scope", "web", "--fix"]));
  assert.throws(() => parseOptions(["format"]));
  assert.throws(() => parseOptions(["dev", "--scope", "web", "--test"]));
  const plan = planFor(parseOptions(["dev", "--scope", "web", "--test", "src/navigation.test.ts"]));
  assert.deepEqual(plan.find((stage) => stage.name === "tests").args, [
    "--filter",
    "@mtg-tool/web",
    "test",
    "--reporter=dot",
    "src/navigation.test.ts",
  ]);
  assert.equal(
    plan.some((stage) => stage.args.includes("--write")),
    false,
  );
  assert.equal(
    plan.some((stage) => stage.name === "build-data"),
    false,
  );
  const api = planFor(parseOptions(["dev", "--scope", "api"]));
  assert.deepEqual(
    api.filter((stage) => stage.name.startsWith("build-")).map((stage) => stage.name),
    ["build-shared", "build-data"],
  );
  assert.equal(parseOptions(["dev", "--scope", "desktop"]).scope, "desktop");
});

test("safe fixes and formatting never opt into unsafe actions", () => {
  const plan = planFor(parseOptions(["fix", "--file", "apps/web/src/navigation.ts"]));
  assert.ok(plan[0].args.includes("--write"));
  assert.equal(plan[0].args.includes("--unsafe"), false);
  assert.equal(plan[0].args.at(-1), "apps/web/src/navigation.ts");
});

test("path boundaries reject escapes and failure output stays bounded", () => {
  assert.throws(() => inside(process.cwd(), "../private.ts"));
  assert.throws(() => inside(process.cwd(), "."));
  assert.equal(inside(process.cwd(), "scripts/verify.mjs"), "scripts/verify.mjs");
  const tail = failureTail(
    Array.from({ length: 60 }, (_, index) => `${index}:\x1b[31m${"x".repeat(800)}\x1b[0m`).join("\n"),
  );
  assert.equal(tail.split("\n").length, 18);
  assert.equal(tail.includes("\x1b"), false);
  assert.ok(tail.split("\n").every((line) => line.length <= 600));
});

test("a failed command keeps its exit code and full log, and stops later stages", async () => {
  const directory = await mkdtemp(join(tmpdir(), "archive-verify-"));
  try {
    const calls = [];
    const output = [];
    const code = await runPlan(
      [
        { name: "first", args: ["one"] },
        { name: "failed", args: ["two"] },
        { name: "later", args: ["three"] },
      ],
      {
        directory,
        print: (line) => output.push(line),
        run: async (args, log) => {
          calls.push(args);
          await writeFile(log, `${"full diagnostic\n".repeat(40)}last error\n`);
          return args[0] === "two" ? 7 : 0;
        },
      },
    );
    assert.equal(code, 7);
    assert.equal(calls.length, 2);
    const summary = JSON.parse(await readFile(join(directory, "summary.json"), "utf8"));
    assert.equal(summary.exitCode, 7);
    assert.equal(summary.plannedStages, 3);
    assert.equal(summary.results.length, 2);
    assert.ok((await readFile(summary.results[1].log, "utf8")).split("\n").length > 40);
    assert.ok(output.some((line) => line.includes("not run after failure")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("quick plan maps changed files to the stages D120 requires", () => {
  const names = (files) => quickPlanFor(files, "origin/main").stages.map((stage) => stage.name);
  assert.deepEqual(quickPlanFor([], "origin/main"), { stages: [], reminders: [] });

  const web = quickPlanFor(["apps/web/src/a.ts"], "origin/main").stages;
  assert.deepEqual(names(["apps/web/src/a.ts"]), [
    "architecture",
    "build-shared",
    "typecheck-web",
    "tests-web",
    "lint",
    "format-changed",
    "knip",
  ]);
  assert.ok(web.find((stage) => stage.name === "tests-web").args.includes("--changed"));

  const data = quickPlanFor(["packages/data/src/a.ts"], "origin/main").stages;
  assert.ok(!data.find((stage) => stage.name === "tests-data").args.includes("--changed"));
  const config = quickPlanFor(["apps/web/vitest.config.ts"], "origin/main").stages;
  assert.ok(!config.find((stage) => stage.name === "tests-web").args.includes("--changed"));

  for (const file of ["pnpm-lock.yaml", "data/fixtures/a.json", "tsconfig.base.json"]) {
    const stages = quickPlanFor([file], "origin/main").stages;
    for (const name of ["shared", "data", "api", "web", "desktop"]) {
      assert.ok(!stages.find((stage) => stage.name === `tests-${name}`).args.includes("--changed"), file);
    }
  }
  assert.ok(!names(["playwright.config.ts"]).some((name) => name.startsWith("tests-")));

  const shared = names(["packages/shared/src/a.ts"]);
  for (const name of ["typecheck-api", "typecheck-data", "typecheck-web"]) assert.ok(shared.includes(name));
  assert.ok(!shared.includes("tests-web"));

  const tooling = names(["scripts/a.mjs", "docs/a.md"]);
  for (const name of ["typecheck-extras", "test-tooling", "docs-check", "lint"]) assert.ok(tooling.includes(name));
  assert.ok(names(["packages/data/scripts/a.ts"]).includes("typecheck-extras"));
  assert.ok(names(["apps/api/scripts/a.ts"]).includes("typecheck-extras"));
  assert.ok(!names(["packages/data/src/a.ts"]).includes("typecheck-extras"));
  assert.equal(tooling.at(-1), "knip");
  assert.equal(quickPlanFor(["tests/e2e/a.spec.ts"], "origin/main").reminders.length, 1);
});

test("a kit library change runs the API tests that load the kit", () => {
  const names = (files) => quickPlanFor(files, "origin/main").stages.map((stage) => stage.name);
  const kit = names(["packages/deck-kit/lib/deck-request.mjs"]);
  assert.deepEqual(kit.slice(0, 4), ["build-shared", "build-data", "tests-api-deck-kit", "deck-kit"]);
  assert.ok(!names(["packages/deck-kit/docs/a.md"]).includes("tests-api-deck-kit"));
  const both = names(["packages/deck-kit/lib/deck-request.mjs", "apps/api/src/a.ts"]);
  assert.ok(both.includes("tests-api") && !both.includes("tests-api-deck-kit"));
});

test("quick plan covers the desktop workspace only for desktop changes", () => {
  const names = (files) => quickPlanFor(files, "origin/main").stages.map((stage) => stage.name);
  const stages = quickPlanFor(["apps/desktop/src/navigation.ts"], "origin/main").stages;
  const desktopNames = stages.map((stage) => stage.name);
  for (const name of ["typecheck-desktop", "tests-desktop", "lint"]) assert.ok(desktopNames.includes(name), name);
  assert.deepEqual(stages.find((stage) => stage.name === "tests-desktop").args, [
    "--filter",
    "@mtg-tool/desktop",
    "test",
    "--reporter=dot",
    "--changed",
    "origin/main",
    "--passWithNoTests",
  ]);
  assert.equal(stages.find((stage) => stage.name === "lint").args.at(-1), ".");
  assert.equal(desktopNames.includes("build-shared"), false);
  for (const file of ["apps/web/src/a.ts", "packages/shared/src/a.ts", "scripts/a.mjs"])
    assert.equal(
      names([file]).some((name) => name.endsWith("-desktop")),
      false,
      file,
    );
});

test("quick mode parses --base and rejects an unresolvable ref", () => {
  assert.equal(parseOptions(["quick"]).base, "origin/main");
  assert.equal(parseOptions(["quick", "--base", "x"]).base, "x");
  assert.throws(() => parseOptions(["quick", "--scope", "web"]));
  assert.equal(
    resolveBase("main", () => 0),
    "main",
  );
  assert.throws(() => resolveBase("nonexistent-ref", () => 1), /nonexistent-ref.*does not resolve/);
  assert.deepEqual(
    changedFiles("b", (args) => (args[0] === "ls-files" ? "z\na\n" : "a\n")),
    ["a", "z"],
  );
});
