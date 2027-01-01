import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cruise } from "dependency-cruiser";
import config from "../dependency-cruiser.config.mjs";

test("architecture rules reject real forbidden imports and allow the intended direction", async () => {
  const directory = await mkdtemp(join(tmpdir(), "archive-architecture-"));
  const previousDirectory = process.cwd();
  try {
    const files = {
      "apps/web/src/bad.ts":
        'import "../../api/src/server.ts"; import "../../api/src/server.test.ts"; import "node:fs"; import "../../../packages/data/src/store.ts";',
      "apps/api/src/server.ts": 'import "../../../packages/shared/src/pure.ts";',
      "apps/api/src/server.test.ts": "export const fixture = 1;",
      "packages/shared/src/bad.ts": 'import "../../../apps/web/src/good.ts"; import "node:fs";',
      "packages/shared/src/pure.ts": "export const value = 1;",
      "packages/data/src/store.ts": 'import "../../shared/src/pure.ts";',
      "apps/web/src/good.ts": 'import "../../../packages/shared/src/pure.ts";',
      "apps/web/src/good.test.ts": 'import "node:assert"; import "./good.ts";',
      "packages/data/src/cycle-a.ts": 'import "./cycle-b.ts";',
      "packages/data/src/cycle-b.ts": 'import "./cycle-a.ts";',
      "packages/data/src/bad.ts": 'import "../../../apps/api/src/server.ts";',
      "apps/api/src/bad.ts": 'import "../../web/src/good.ts";',
      "apps/web/src/missing.ts": 'import "./does-not-exist.ts";',
      "apps/web/src/type-a.ts": 'import type { B } from "./type-b.ts"; export const value = 1; export type A = B;',
      "apps/web/src/type-b.ts":
        'import { value } from "./type-a.ts"; export const other = value; export type B = string;',
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), content);
    }
    process.chdir(directory);
    const result = await cruise(["apps", "packages"], {
      baseDir: directory,
      outputType: "json",
      validate: true,
      ruleSet: { forbidden: config.forbidden },
      tsPreCompilationDeps: "specify",
    });
    const report = JSON.parse(result.output);
    const violations = report.summary.violations;
    const rules = new Set(violations.map((violation) => violation.rule.name));
    for (const rule of [
      "web-does-not-import-server",
      "web-does-not-import-node",
      "shared-is-independent",
      "shared-does-not-import-node",
      "production-does-not-import-tests",
      "no-runtime-cycles",
      "data-does-not-import-apps",
      "api-does-not-import-web",
      "no-unresolved-source-imports",
    ]) {
      assert.ok(rules.has(rule), `Missing expected violation: ${rule}; ${JSON.stringify(violations)}`);
    }
    assert.equal(
      violations.some((violation) => /good(?:\.test)?\.ts$|pure\.ts$|store\.ts$|type-[ab]\.ts$/.test(violation.from)),
      false,
    );
    assert.equal(report.summary.totalCruised >= Object.keys(files).length, true);
  } finally {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  }
});
