import { expect, it } from "vitest";
import { stopProcessTree } from "./process-tree.js";

it("resolves when the owned PID has already exited", async () => {
  await expect(stopProcessTree(2_147_483_000)).resolves.toBeUndefined();
});
