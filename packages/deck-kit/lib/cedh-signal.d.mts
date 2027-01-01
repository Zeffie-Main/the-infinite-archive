import type { CedhSignal } from './analysis.mjs';

export function loadCedhSignal(dir?: string, now?: number): Promise<CedhSignal | null>;
