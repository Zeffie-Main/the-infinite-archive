import assert from "node:assert/strict";
import { test } from "node:test";
import { assertNoCardData, assertRemovablePath, nextPatchVersion, parseLoggedPort } from "./installer-check.mjs";

test("cleanup removes only the short-path dirs or paths inside the check scratch", () => {
  const scratch = "C:\\wt\\ia777\\.local\\installer-check\\stamp";
  const shortPaths = ["C:\\i", "C:\\ir", "C:\\t"];
  for (const path of [...shortPaths, `${scratch}\\data`, `${scratch}\\profile`]) {
    assert.doesNotThrow(() => assertRemovablePath(scratch, shortPaths, path), path);
  }
  for (const path of [
    "C:\\",
    "C:\\Windows",
    "C:\\wt\\ia777\\.local\\other",
    "C:\\Users\\me\\AppData\\Local\\The Infinite Archive",
  ]) {
    assert.throws(() => assertRemovablePath(scratch, shortPaths, path), /Refusing to remove/u, path);
  }
});

test("the upgrade installer is a higher semver than the installed one", () => {
  assert.equal(nextPatchVersion("0.0.0"), "0.0.1");
  assert.equal(nextPatchVersion("1.4.9"), "1.4.10");
  assert.equal(nextPatchVersion("2.0.0-beta.1"), "2.0.1");
  assert.throws(() => nextPatchVersion("1.4"), /not semver/u);
});

test("the shell's last logged port is used and malformed logs refuse", () => {
  assert.equal(
    parseLoggedPort("2026-12-02T00:00:00Z port 51234\n2026-12-02T00:00:01Z sidecar-ready port=51235\n"),
    51234,
  );
  assert.equal(parseLoggedPort("port 51234\nport 51235\n"), 51235);
  assert.throws(() => parseLoggedPort("no port here"), /named no loopback port/u);
  assert.throws(() => parseLoggedPort("port 0"), /invalid port/u);
  assert.throws(() => parseLoggedPort("port 70000"), /invalid port/u);
});

test("the installer's app and rules files pass, card data and collection files refuse", () => {
  assertNoCardData(["runtime/node.exe", "apps/api/src/index.js", "data/rules-profiles/commander.json"]);
  for (const path of [
    "catalog/catalog.sqlite",
    "catalog/catalog.sqlite-wal",
    "private.db",
    "Every Card.csv",
    "data/fixtures/scryfall-bulk/all-cards.jsonl",
  ]) {
    assert.throws(() => assertNoCardData([path]), /shipped/u, path);
  }
});
