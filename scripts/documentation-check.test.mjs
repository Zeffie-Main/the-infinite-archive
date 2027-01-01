import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkDocumentation } from "./documentation-check.mjs";

async function makeRoot(files) {
  const root = await mkdtemp(join(tmpdir(), "archive-docs-"));
  for (const [path, body] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  return root;
}

async function withRoot(files, run) {
  const root = await makeRoot(files);
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("resolves Unicode, duplicate, explicit, and cross-document anchors", async () => {
  await withRoot(
    {
      "package.json": JSON.stringify({ scripts: { check: "node scripts/check.mjs" } }),
      "scripts/check.mjs": "// fixture\n",
      "apps/web/package.json": JSON.stringify({
        name: "@mtg-tool/web",
        scripts: { dev: "vite" },
      }),
      "docs/main.md": [
        "# Café menu",
        "## Café menu",
        '<a id="explicit"></a><a name="legacy"></a>',
        "[same](#caf%C3%A9-menu) [duplicate](#café-menu-1)",
        "[encoded](nested/other%20doc.md#the-other)",
        "[explicit](#explicit) [legacy](#legacy)",
        "```md",
        "## Hidden",
        "```",
        "<!-- check-commands -->",
        "```sh",
        "pnpm check",
        "pnpm --filter @mtg-tool/web dev",
        "node scripts/check.mjs",
        "```",
        "<!-- /check-commands -->",
        "Historical only: `pnpm removed` and `node scripts/removed.mjs`.",
      ].join("\n"),
      "docs/nested/other doc.md": "# The other\n",
    },
    async (root) => {
      const result = await checkDocumentation(root);
      assert.deepEqual(result.errors, []);
      assert.equal(result.documents, 2);
    },
  );
});

test("reports missing anchors, duplicate suffixes, and malformed or outside targets", async () => {
  await withRoot(
    {
      "README.md": "[outside](../outside.md)\n",
      "config/bad.json": "{",
      "docs/broken.md": [
        "# Present",
        "[missing](#absent)",
        "## Repeat",
        "## Repeat",
        "[too-many](#repeat-2)",
        "[bad uri](bad%ZZ.md)",
        "```md",
        "## Hidden",
        "```",
        "[hidden](#hidden)",
      ].join("\n"),
    },
    async (root) => {
      const result = await checkDocumentation(root);
      const errors = result.errors.join("\n");
      assert.match(errors, /#absent/);
      assert.match(errors, /#repeat-2/);
      assert.match(errors, /malformed link URI/);
      assert.match(errors, /leaves the project/);
      assert.match(errors, /#hidden/);
      assert.match(errors, /invalid JSON/);
    },
  );
});

test("refuses linked destinations and ignores private or generated trees", async () => {
  const root = await mkdtemp(join(tmpdir(), "archive-docs-"));
  const outside = await mkdtemp(join(tmpdir(), "archive-docs-outside-"));
  const link = join(root, "docs", "linked");
  try {
    await writeFile(join(outside, "target.md"), "# Outside\n");
    await mkdir(join(root, "docs"), { recursive: true });
    await symlink(outside, link, "junction");
    await writeFile(join(root, "docs", "index.md"), "[linked](linked/target.md)\n");
    for (const path of [
      ".local/private.md",
      "docs/node_modules/generated.md",
      "docs/dist/generated.md",
      "docs/playwright-report/generated.md",
      "docs/test-results/generated.md",
      "docs/third-party/generated.md",
      "data/downloads/private.md",
      "data/imports/private.md",
      "data/backups/private.md",
    ]) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "[bad](#missing)\n");
    }
    const result = await checkDocumentation(root);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /linked path/);
    assert.equal(result.documents, 1);
  } finally {
    await rm(link, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("validates only marked current commands", async () => {
  await withRoot(
    {
      "package.json": JSON.stringify({ scripts: { check: "node scripts/check.mjs" } }),
      "scripts/check.mjs": "// fixture\n",
      "apps/web/package.json": JSON.stringify({
        name: "@mtg-tool/web",
        scripts: { dev: "vite" },
      }),
      "docs/commands.md": [
        "Historical only: `pnpm removed` and `node scripts/removed.mjs`.",
        "<!-- check-commands -->",
        "```sh",
        "pnpm missing",
        "pnpm --filter @mtg-tool/web absent",
        "node scripts/missing.mjs",
        "```",
        "<!-- /check-commands -->",
      ].join("\n"),
    },
    async (root) => {
      const result = await checkDocumentation(root);
      const errors = result.errors.join("\n");
      assert.match(errors, /unknown pnpm script "missing"/);
      assert.match(errors, /unknown pnpm script "absent" for @mtg-tool\/web/);
      assert.match(errors, /missing node script "scripts\/missing\.mjs"/);
      assert.equal(result.errors.length, 3);
      assert.doesNotMatch(errors, /removed/);
    },
  );
});
