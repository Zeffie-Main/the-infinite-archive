# Bundled mana symbols

`symbols/` holds unchanged mana symbols and the tap and untap symbols from Scryfall's card-symbol SVGs, fetched once from
`https://api.scryfall.com/symbology` (the permitted Scryfall interface) with the app's
client name and serialized at most five request starts per second. The
committed `symbols/manifest.json` records the source URL, fetch date, and each file's SHA-256
and byte count. `apps/web/src/mana-symbol-bundle.ts` is generated from that manifest; rerun
`node scripts/fetch-mana-symbols.mjs` and verify with `node scripts/fetch-mana-symbols.mjs --check`.

The app renders mana costs, color-identity glyphs and rules-text symbols from these same-origin files, so symbols
work offline. An unrecognized symbol is shown as its raw text, never guessed.

## Source and license boundary

The symbols are Wizards of the Coast card symbols served by Scryfall and are used under the
Wizards of the Coast Fan Content Policy: free and noncommercial. The code license does not cover them. Do not add
other assets whose reuse terms are unknown.
