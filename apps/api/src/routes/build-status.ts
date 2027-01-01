import type { FastifyInstance } from "fastify";
import { type RunningBuild, readBuildState } from "../build-status.js";

export interface BuildStatusRouteDeps {
  repoRoot: string;
  /** Captured at startup; direct dev/test servers omit it and stay quiet. */
  runningBuild: RunningBuild | null;
}

export function registerBuildStatusRoutes(app: FastifyInstance, deps?: BuildStatusRouteDeps) {
  // Presentation-only read: it never opens the catalog, starts a job or returns
  // a revision, path or environment value.
  app.get("/api/build-status", { config: { splitStore: "static" } }, async (request, reply) => {
    if (Object.keys(request.query as object).length > 0)
      return reply.code(400).send({ error: "Build status accepts no query parameters" });
    return { state: deps ? await readBuildState(deps.repoRoot, deps.runningBuild) : "current" };
  });
}
