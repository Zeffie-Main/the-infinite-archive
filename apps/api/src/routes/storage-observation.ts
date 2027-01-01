import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { StorageObservationController } from "../storage-observation.js";

export interface StorageObservationRouteDeps {
  controller: StorageObservationController;
  /** Existing maintenance jobs win the single-writer slot before a new job starts. */
  otherMaintenanceRunning?: () => boolean;
}

const emptyJsonBodySchema = z.strictObject({});

function hasQueryParameters(query: unknown): boolean {
  return typeof query === "object" && query !== null && Object.keys(query).length > 0;
}

export function registerStorageObservationRoutes(app: FastifyInstance, deps: StorageObservationRouteDeps) {
  // Cheap read: it only reports the process-local controller state. It never
  // starts a job, reads inventory or touches the managed storage roots.
  app.get("/api/system/storage/status", { config: { splitStore: "job" } }, async (request, reply) => {
    if (hasQueryParameters(request.query))
      return reply.code(400).send({ error: "Storage status accepts no query parameters" });
    return deps.controller.status;
  });

  app.post("/api/system/storage/observe", { config: { splitStore: "job" } }, async (request, reply) => {
    if (hasQueryParameters(request.query))
      return reply.code(400).send({ error: "Storage observation accepts no query parameters" });
    if (!emptyJsonBodySchema.safeParse(request.body === undefined ? {} : request.body).success)
      return reply.code(400).send({ error: "Storage observation accepts an empty JSON object only" });
    const status = deps.controller.status;
    if (status.supported === false) return reply.code(501).send({ error: status.reason });
    if (deps.otherMaintenanceRunning?.())
      return reply.code(409).send({ error: "Wait for the current maintenance job before observing storage" });
    const outcome = deps.controller.start();
    if (outcome.status === "started") return reply.code(202).send(deps.controller.status);
    if (outcome.status === "unsupported") return reply.code(501).send({ error: outcome.reason });
    if (outcome.status === "closed")
      return reply.code(409).send({ error: "Storage observation is unavailable while the app is closing" });
    return reply.code(409).send({ error: "A storage observation is already running" });
  });

  app.post("/api/system/storage/observe/cancel", { config: { splitStore: "job" } }, async (request, reply) => {
    if (hasQueryParameters(request.query))
      return reply.code(400).send({ error: "Storage observation cancellation accepts no query parameters" });
    if (!emptyJsonBodySchema.safeParse(request.body === undefined ? {} : request.body).success)
      return reply.code(400).send({ error: "Storage observation cancellation accepts an empty JSON object only" });
    const outcome = deps.controller.cancel();
    if (outcome.status === "requested") return reply.code(202).send(deps.controller.status);
    if (outcome.status === "unsupported") return reply.code(501).send({ error: outcome.reason });
    if (outcome.status === "closed")
      return reply.code(409).send({ error: "Storage observation is unavailable while the app is closing" });
    return reply.code(409).send({ error: "No storage observation is running" });
  });
}
