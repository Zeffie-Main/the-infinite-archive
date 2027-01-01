import { downloadRuleBook, type FetchImplementation, readRuleBook, type RuleBookDownloadResult } from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";

export interface RuleBookRouteDeps {
  dataRoot: string;
  fetch?: FetchImplementation;
}

const DOWNLOAD_ERROR = "The rules couldn't be downloaded. Check your internet connection and try again.";

export function registerRuleBookRoutes(app: FastifyInstance, deps: RuleBookRouteDeps): void {
  let downloadRun: Promise<RuleBookDownloadResult> | undefined;
  app.get("/api/rule-book/status", { config: { splitStore: "static" } }, async () => {
    const current = await readRuleBook(deps.dataRoot);
    if (current.state !== "ready") return { state: current.state };
    return { state: "ready", effectiveDate: current.book.effectiveDate, downloadedAt: current.downloadedAt };
  });
  app.get("/api/rule-book", { config: { splitStore: "static" } }, async () => readRuleBook(deps.dataRoot));
  app.post(
    "/api/rule-book/download",
    { config: { splitStore: "static" }, exposeHeadRoute: false },
    async (_request, reply) => {
      if (!downloadRun) {
        downloadRun = downloadRuleBook({
          dataRoot: deps.dataRoot,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
        }).finally(() => {
          downloadRun = undefined;
        });
      }
      try {
        return await downloadRun;
      } catch {
        return reply.code(502).send({ error: DOWNLOAD_ERROR });
      }
    },
  );
}
