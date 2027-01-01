/// <reference path="./mana-kit-modules.d.ts" />

import { parentPort, workerData } from "node:worker_threads";
import { suggestCommanders } from "../../../../packages/deck-kit/lib/commander-shortlist.mjs";
import type { KitCard } from "../../../../packages/deck-kit/lib/data.mjs";

export interface CommanderIdeasWorkerData {
  cards: KitCard[];
  theme: string | null;
  colors: string | null;
}

export type CommanderIdeasWorkerResult = { names: string[]; fitsTheme: boolean };

function commanderIdeas({ cards, theme, colors }: CommanderIdeasWorkerData): CommanderIdeasWorkerResult {
  const names = (options: { theme?: string | null }) =>
    suggestCommanders({ cards, colors, top: 5, ...options }).map(({ name }) => name);
  const fitting = names({ theme });
  if (fitting.length || !theme || colors == null) return { names: fitting, fitsTheme: fitting.length > 0 };
  return { names: names({}), fitsTheme: false };
}

if (parentPort) parentPort.postMessage(commanderIdeas(workerData as CommanderIdeasWorkerData));
