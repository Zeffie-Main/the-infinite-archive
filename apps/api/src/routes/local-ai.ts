import { localAiReadRequestSchema, localAiSettingsSchema } from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { type createLocalAi, isLocalAiModelName, LocalAiError } from "../local-ai.js";

const errors = {
  LOCAL_AI_OFF: "Local AI is turned off",
  LOCAL_AI_MISSING: "Local AI needs a local engine and model",
  LOCAL_AI_FAILED: "Local AI could not answer",
};

export function registerLocalAiRoutes(app: FastifyInstance, localAi: ReturnType<typeof createLocalAi>) {
  app.get("/api/chat/local-ai", { config: { splitStore: "static" } }, () => localAi.status());

  app.post("/api/chat/local-ai", { config: { splitStore: "static" } }, async (request, reply) => {
    const parsed = localAiSettingsSchema.safeParse(request.body);
    if (!parsed.success || (parsed.data.model !== null && !isLocalAiModelName(parsed.data.model))) {
      return reply.code(400).send({ error: "Choose valid local AI settings" });
    }
    try {
      return await localAi.configure(parsed.data);
    } catch {
      return reply.code(409).send({ error: "Local AI settings could not be saved" });
    }
  });

  app.post("/api/chat/local-ai/read", { config: { splitStore: "static" } }, async (request, reply) => {
    const parsed = localAiReadRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter a valid local AI request" });

    const client = new AbortController();
    const cancel = () => client.abort();
    reply.raw.once("close", cancel);
    if (reply.raw.destroyed) cancel();
    try {
      return { action: await localAi.read(parsed.data, client.signal) };
    } catch (error) {
      const code = error instanceof LocalAiError ? error.code : "LOCAL_AI_FAILED";
      return reply.code(code === "LOCAL_AI_FAILED" ? 503 : 409).send({ error: errors[code], code });
    } finally {
      reply.raw.off("close", cancel);
    }
  });
}
