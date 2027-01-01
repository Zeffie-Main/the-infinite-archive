// Preloaded with --import before tsx: both settings must exist before the
// measurement modules (and native better-sqlite3) initialize.
import { fileURLToPath } from "node:url";

process.env.SQLITE_USE_URI ??= "1";
// Route workspace imports through the built packages so the API routes and the
// measurement writer share one module instance (Windows junctions are not
// canonicalized by Node's ESM loader in every environment).
process.env.TSX_TSCONFIG_PATH ??= fileURLToPath(new URL("./latency-budget.tsconfig.json", import.meta.url));
