export interface InitializeFlags {
  readonly resume: boolean;
  readonly commanderFacts: boolean;
  readonly empty: boolean;
}

/** All initialize flags are parsed together; no flag may hide in an ignored positional slot. */
export function parseInitializeFlags(args: readonly (string | undefined)[]): InitializeFlags {
  const flags = args.filter((flag): flag is string => Boolean(flag));
  const allowed = new Set(["--resume", "--commander-facts", "--empty"]);
  const unknown = flags.find((flag) => !allowed.has(flag));
  if (unknown) throw new Error(`Unknown initialize flag: ${unknown}`);
  if (new Set(flags).size !== flags.length) throw new Error("Duplicate initialize flag");
  const empty = flags.includes("--empty");
  if (empty && !flags.includes("--commander-facts"))
    throw new Error("An empty store requires --commander-facts");
  return {
    resume: flags.includes("--resume"),
    commanderFacts: flags.includes("--commander-facts"),
    empty,
  };
}
