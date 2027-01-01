import { spawn } from "node:child_process";
import { beginArtifact, finishArtifact, initializeArtifacts, maintainArtifacts, projectRoot } from "./artifacts.mjs";

// Runs a known producer once, retaining its ordinary exit code and output.
// The producer still owns exclusive output creation and its original assertions.
export async function runManagedProducer({
  path,
  kind,
  group,
  dependencies = [],
  lifecycle,
  gates = [],
  root = projectRoot,
  entry = process.argv[1],
  args = process.argv.slice(2),
}) {
  const artifact = await beginArtifact({
    root,
    path,
    kind,
    group,
    dependencies,
    gates,
    lifecycle,
    reserveOnly: true,
  });
  let code = 1;
  try {
    await initializeArtifacts(root);
    code = await new Promise((done, reject) => {
      const child = spawn(process.execPath, [entry, ...args], {
        cwd: root,
        stdio: "inherit",
        windowsHide: true,
        env: { ...process.env, ARCHIVE_ARTIFACT_CHILD: entry },
      });
      child.once("error", reject);
      child.once("close", (value) => done(value ?? 1));
    });
  } finally {
    await finishArtifact(root, artifact.id, code === 0 ? "passed" : "failed");
    await maintainArtifacts(root);
  }
  return code;
}
