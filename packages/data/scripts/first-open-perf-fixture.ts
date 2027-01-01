// Authored SYNTHETIC real-size store for first-open timing (#171): ~100k printings, ~15k lots over 30 binders, 5 decks.
// Usage: tsx first-open-perf-fixture.ts <empty-parent-directory> [printings=100000] [lots=15000]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";

const [parent, printingsText = "100000", lotsText = "15000"] = process.argv.slice(2);
assert(parent, "Expected the parent directory for the fixture");
const printings = Number(printingsText), lots = Number(lotsText);
const binders = 30, decks = 5, at = "2026-10-10T00:00:00.000Z";
const fixture = await createNamedCollectionFixture({
  comparisonPrintings: printings,
  distinctCards: true,
  parent: resolve(parent),
  seedOriginal(sqlite) {
    const cards = sqlite.prepare("SELECT printing_id p, oracle_id o FROM printings WHERE oracle_id IS NOT NULL AND printing_id IN (SELECT printing_id FROM printing_finishes GROUP BY printing_id HAVING count(*)=3)").all() as { p: string; o: string }[];
    assert(cards.length >= printings, "Catalog is smaller than requested");
    const finishes = ["nonfoil", "foil", "etched"];
    const source = sqlite.prepare("INSERT INTO collection_sources VALUES(?,'manual',?,?)");
    const snapshot = sqlite.prepare("INSERT INTO collection_snapshots VALUES(?,?,NULL,NULL,'manual-edit',?)");
    const head = sqlite.prepare("INSERT INTO collection_source_heads VALUES(?,?)");
    const lot = sqlite.prepare(`INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at)
      VALUES(?,?,?,?,'near-mint','en',?,'manual',?,?)`);
    const member = sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES(?,?)");
    sqlite.transaction(() => {
      for (let b = 0; b < binders; b++) {
        const ns = `perf-binder-${b}`, snap = `perf-snapshot-${b}`;
        source.run(ns, at, at); snapshot.run(snap, ns, at); head.run(ns, snap);
        for (let i = 0; i < lots / binders; i++) {
          const card = cards[(b * 7919 + i * 31) % cards.length]!, id = randomUUID();
          lot.run(id, card.o, card.p, finishes[i % 3], 1 + (i % 4), ns, at); member.run(snap, id);
        }
      }
      const deck = sqlite.prepare("INSERT INTO decks VALUES(?,?,0)");
      const version = sqlite.prepare("INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json) VALUES(?,?,1,NULL,?,?,'commander-paper-multiplayer','','{}')");
      const deckHead = sqlite.prepare("INSERT INTO deck_heads VALUES(?,?)");
      const entry = sqlite.prepare(`INSERT INTO deck_entries(version_id,entry_id,board,quantity,name,identity_state,oracle_id,printing_state,printing_id,finish_state,finish)
        VALUES(?,?,'mainboard',1,'Synthetic','known',?,'printing',?,'exact','nonfoil')`);
      for (let d = 0; d < decks; d++) {
        deck.run(`perf-deck-${d}`, at); version.run(`perf-version-${d}`, `perf-deck-${d}`, at, `Perf deck ${d}`); deckHead.run(`perf-deck-${d}`, `perf-version-${d}`);
        for (let i = 0; i < 99; i++) { const card = cards[(d * 104729 + i * 17) % cards.length]!; entry.run(`perf-version-${d}`, `e${i}`, card.o, card.p); }
      }
    })();
  },
});
const handle = { root: fixture.root, checkpoint: fixture.paths.namedCheckpoint, pin: fixture.pins.namedCheckpoint };
fixture.stores.close();
await writeFile(join(resolve(parent), "handle.json"), JSON.stringify(handle, null, 2));
console.log(JSON.stringify(handle));
