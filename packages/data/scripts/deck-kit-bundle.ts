// Re-exports the bundled deck-builder data functions from the data package
// (#2286). The implementation lives in packages/data/src so the API can import
// placement through @mtg-tool/data as well as the build scripts.
export * from "../src/deck-kit-bundle.js";
