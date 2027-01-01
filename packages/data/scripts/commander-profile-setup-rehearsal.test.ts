import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
	"reviews and installs a dated profile through the populated authored production facts store, refusing stale and malformed state with complete rollback",
	() => {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				fileURLToPath(
					new URL("./commander-profile-setup-rehearsal.ts", import.meta.url),
				),
			],
			{
				env: { ...process.env, SQLITE_USE_URI: "1" },
				windowsHide: true,
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(JSON.parse(result.stdout.trim())).toEqual({
			privateInputUsed: false,
			selectable: false,
			populatedFacts: true,
			initialInstallOnly: true,
			immutablePreparedPlan: true,
			callerFingerprintChecked: true,
			malformedActiveFailClosed: true,
			transactionLocalHeadAndFactsGuard: true,
			candidateCollisionRefused: true,
			lateFaultAllStateRollback: true,
			independentBackupRestore: true,
		});
	},
	125_000,
);
