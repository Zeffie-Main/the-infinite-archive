/** Rewrites a short wish ("lifegain vampires for $75") into the form the request reader knows. */
const CLAUSE_START =
  /\s*[,;]\s*(?:and\s+|but\s+)?|\s+(?:but\s+)?(?=(?:without|no|max|maximum|at most|at least|min|minimum|for|under|below|bracket|using|only|with|in|low|high)\b)/i;
export const REFUSES =
  /\b(?:no|not|without|never|don['’]?t|nothing|except|avoid|against|beats?|beating|handles?|less|fewer|than|instead|hates?)\b/i;
const OPENING =
  /^(?:please\s+|let['’]?s\s+)?(?:can you\s+|could you\s+)?(?:(?:build|make|create|brew|design|give|play)(?:\s+(?:me|us))?|i(?:\s+want|['’]d\s+like|\s+would\s+like)(?:\s+to\s+(?:build|make|play))?)\b\s*/i;
const COLOUR_LETTERS: Record<string, string> = { W: "white", U: "blue", B: "black", R: "red", G: "green" };
const CONNECTORS = new Set(
  "a an one the and with in my me some based themed theme style tribal typal kindred deck decks commander edh please good nice cool fun something anything".split(
    " ",
  ),
);

/** "Voja" names "Voja, Jaws of the Conclave"; "Dark" alone does not name "Dark Leo & Shredder". */
export function isGivenName(phrase: string, name: string): boolean {
  return phrase.includes(" ") || /^(?:$|,| (?:of|the)\b)/i.test(name.slice(phrase.length));
}

/** "simic ramp" is a deck built on that job, so it wants lots of it; "some removal" keeps its own amount. */
const JOBS = /^(some )?(?:land )?(ramp|removal|card draw|draw|board wipes)$/i;

interface RespelledWords {
  commanders: string[];
  themes: string[];
  colours: string[];
  kept: string[];
}

const emptyWords = (): RespelledWords => ({ commanders: [], themes: [], colours: [], kept: [] });

export function respellRequest(
  text: string,
  {
    names,
    isTheme,
    isColour,
    reads,
  }: {
    names: readonly string[];
    isTheme: (phrase: string) => boolean;
    isColour: (word: string) => boolean;
    reads: (sentence: string, withCards: boolean) => boolean;
  },
): string {
  // A name such as "Atraxa, Praetors' Voice" is one word here, so its comma splits nothing.
  const maskedValues: string[] = [];
  const mask = (value: string) => `§${maskedValues.push(value) - 1}§`;
  let maskedText = text.replace(/"[^"]*"/g, mask);
  for (const name of names) {
    const at = maskedText.toLowerCase().indexOf(name.toLowerCase());
    if (at >= 0) maskedText = maskedText.slice(0, at) + mask(`"${name}"`) + maskedText.slice(at + name.length);
  }
  maskedText = maskedText.replace(/(?:\s*\b(?:around|with|led by|headed by))?\s*(§\d+§)/gi, ", $1,");
  const unmask = (value: string) => value.replace(/§(\d+)§/g, (_, index) => maskedValues[Number(index)] ?? "");
  let afterRefusal = false;
  const splitClause = (words: string[], readable: (phrase: string) => boolean, found: RespelledWords): boolean => {
    let commanderRun: string[] = [];
    const finishCommanderRun = () => {
      if (!commanderRun.length) return true;
      const phrase = commanderRun.join(" ");
      commanderRun = [];
      if (!/^\p{Lu}/u.test(phrase)) return false;
      const start = phrase.toLowerCase();
      const full = names.filter(
        (name) => name.toLowerCase().startsWith(start) && !/[\p{L}'’-]/u.test(name.charAt(start.length)),
      );
      if (full.length === 1 && !isGivenName(phrase, full[0] ?? "")) return false;
      if (full.length) found.commanders.push(full.length === 1 ? `"${full[0]}"` : phrase);
      return full.length > 0;
    };
    for (let index = 0; index < words.length; ) {
      const word = words[index] ?? "";
      const lower = word.toLowerCase();
      const next = words[index + 1]?.toLowerCase() ?? "";
      let wordCount = Math.min(3, words.length - index);
      // "cheap removal" is about those cards, not the deck, so it stays unread.
      let job: RegExpExecArray | null = null;
      if (!afterRefusal && !/^cheap$/i.test(words[index - 1] ?? ""))
        for (let count = wordCount; count && !job; count -= 1)
          job = JOBS.exec(words.slice(index, index + count).join(" "));
      while (
        wordCount &&
        (job ||
          words.slice(index, index + wordCount).some((part) => CONNECTORS.has(part.toLowerCase())) ||
          !isTheme(words.slice(index, index + wordCount).join(" ")))
      )
        wordCount -= 1;
      if (/§/.test(word)) {
        if (!finishCommanderRun()) return false;
        found.commanders.push(unmask(word));
        wordCount = 1;
      } else if (wordCount) {
        if (!finishCommanderRun()) return false;
        found.themes.push(words.slice(index, index + wordCount).join(" "));
      } else if (/^(?=[WUBRG]{2,5}$)(?!.*(.).*\1)/.test(word)) {
        if (!finishCommanderRun()) return false;
        found.colours.push(...[...word].map((letter) => COLOUR_LETTERS[letter] ?? letter));
        wordCount = 1;
      } else if (lower.split(/[-/]/).every((part) => part === "mono" || isColour(part))) {
        if (!finishCommanderRun()) return false;
        const mono = lower === "mono" && isColour(next);
        found.colours.push(mono ? `mono-${next}` : lower);
        wordCount = mono ? 2 : 1;
      } else if (job) {
        if (!finishCommanderRun()) return false;
        // "with land ramp" wants a normal amount, just like "with ramp".
        const amount = words.slice(0, index).some((part) => /^with$/i.test(part)) ? "some " : "lots of ";
        found.kept.push(`${job[1] ?? amount}${job[2]}`);
        wordCount = job[0].split(" ").length;
      } else if (CONNECTORS.has(lower)) {
        if (!finishCommanderRun()) return false;
        wordCount = 1;
      } else {
        for (wordCount = Math.min(3, words.length - index); wordCount; wordCount -= 1)
          if (readable(words.slice(index, index + wordCount).join(" "))) break;
        if (wordCount) {
          if (!finishCommanderRun()) return false;
          found.kept.push(words.slice(index, index + wordCount).join(" "));
        } else {
          commanderRun.push(word);
          wordCount = 1;
        }
      }
      index += wordCount;
    }
    return finishCommanderRun();
  };
  const rewritten = emptyWords();
  let unknownClauseSeen = false;
  for (const rawClause of maskedText
    .replace(/[.!?]+$/, "")
    .replace(OPENING, "")
    .split(CLAUSE_START)) {
    const clause = rawClause?.trim();
    if (!clause) continue;
    const words = clause.split(/\s+/);
    if (words.every((word) => CONNECTORS.has(word.toLowerCase()))) continue;
    const readable = (phrase: string, withCards = false) => reads(`build a deck, ${phrase}`, withCards);
    // "no tutors, storm" may refuse storm too; "no tutors, with storm" wants it.
    if (/§|^(?:with|in)\b/i.test(clause)) afterRefusal = false;
    if (REFUSES.test(clause)) afterRefusal = true;
    const known = !/§/.test(clause) && !isTheme(clause) && (readable(clause) || readable(clause, true));
    if (REFUSES.test(clause) || known) {
      rewritten.kept.push(unmask(clause));
      continue;
    }
    const found = emptyWords();
    if (!splitClause(words, readable, found)) {
      rewritten.kept.push(unmask(clause));
      unknownClauseSeen = true;
      continue;
    }
    // A bare theme after a refusal or an unrecognised phrase stays unread, as in the first reading.
    if ((unknownClauseSeen || afterRefusal) && (found.themes.length || found.colours.length)) {
      rewritten.kept.push(unmask(clause));
      continue;
    }
    rewritten.commanders.push(...found.commanders);
    rewritten.themes.push(...found.themes);
    rewritten.colours.push(...found.colours);
    rewritten.kept.push(...found.kept);
  }
  return unmask(
    [
      "build a deck",
      ...rewritten.commanders.map((name) => `with ${name}`),
      ...(rewritten.themes.length ? [`with ${rewritten.themes.join(" and ")}`] : []),
      ...(rewritten.colours.length ? [`in ${rewritten.colours.join(" and ")}`] : []),
      ...rewritten.kept,
    ].join(", "),
  );
}
