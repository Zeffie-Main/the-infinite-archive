import { readCardDescription } from "./card-description.js";
import type { CardRef, ChatChange, ChatIntent, ChatTarget, DeckFactKind, KnownNames } from "./intent.js";

const open = { kind: "open" } as const;
const targetKinds = ["deck", "wishlist", "binder"] as const;
const nameLists = { deck: "decks", wishlist: "wishlists", binder: "binders" } as const;
const numbers = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
];
const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const countToken = String.raw`(?:\d+x?|x\d+|${numbers.join("|")}|a|an|another)`;
const setQuantity = new RegExp(`^(.+) to (${countToken})$`, "i");
const leadingCount = new RegExp(`^(${countToken})(?: (?:more|cop(?:y|ies) of))? (.+)$`, "i");
const quoteToken = /\uE000(\d+)\uE001/g;
const changeVerb = /^(add|put|wishlist|remove|cut|delete|drop|take(?: out)?|set|swap|replace|trade) (.+)$/i;
const secondCommand =
  /(?:\b(?:and|then|also|but|please) +|(?:[,;/] *|[.!?&] +))(?:then +)?(?:add|put|wishlist|remove|cut|take|drop|set|swap|replace|trade|delete|rename|make|create|start|new wishlist|build|show|open|find|search)\b/i;
const negation =
  /^(?:don't|do not|never|not) |^(?:add|put|wishlist|remove|cut|delete|drop|take(?: out)?|set|swap|replace|trade|rename|make|create|start|open|show|find|search|build) (?:don't |do not |never (?!\/\/)|not (?!of ))/i;
const topics: readonly [DeckFactKind | "total" | "cards" | "missing-price", RegExp][] = [
  ["missing-price", /\b(?:no price|without (?:a )?price|unpriced)\b/gi],
  [
    "cards",
    /\b(?:(?:price )?breakdown by card|break down(?: (?:the )?(?:cost|price))? by card|most expensive cards?|priciest(?: cards?)?)\b/gi,
  ],
  ["total", /\b(?:price breakdown|break down (?:the )?cost|how much is|costs?|prices?|worth|value)\b/gi],
  ["upgrades", /\b(?:upgrades?|improve|better|swap ideas|what should i cut)\b/gi],
  ["ramp", /\b(?:ramp|mana rocks?|mana acceleration)\b/gi],
  ["draw", /\b(?:card draw|draw cards)\b/gi],
  ["wipes", /\b(?:board wipes?|wraths?|sweepers?)\b/gi],
  ["mana", /\b(?:mana (?:base|sources?)|mana|colou?rs?|sources)\b/gi],
  ["lands", /\blands?\b/gi],
  ["size", /\b(?:card count|cards)\b/gi],
  ["removal", /\bremoval\b/gi],
  ["legality", /\b(?:legal|allowed)\b/gi],
  ["bracket", /\bbracket\b/gi],
  ["needs", /\b(?:needs?|missing|lacks?|holes|short on)\b/gi],
];
const questionFillers = new Set(
  "how many much what what's whats which is are was were be does do did can could should would i my me we you have has run play in on of for the a an some any there show open tell give list count please still enough right now total best cheap suggest about and anything it this more".split(
    " ",
  ),
);

function deckQuestion(
  sentence: string,
  names: readonly string[],
  targetFor: (value: string) => ChatTarget | "ambiguous" | null,
): ChatIntent | "ambiguous" | null {
  const named = names
    .toSorted((left, right) => right.length - left.length)
    .map((name) => name.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"));
  const kinds = "deck|wishlist|binder";
  const namedPattern = "(?:" + named.join("|") + ")";
  const alternatives = [
    ...(named.length
      ? ["(?:" + kinds + ") " + namedPattern, namedPattern + "(?: (?:deck|wishlist|binder|list))?"]
      : []),
    kinds,
    "my list|here|it",
  ];
  const pattern = new RegExp(
    "(?<!\\S)(?:(?:this|my|the) )?(?:" + alternatives.join("|") + ")(?:'s|')?(?= |,|$),?",
    "gi",
  );
  const targets: ChatTarget[] = [];
  let ambiguous = false;
  const question = sentence
    .replace(/\bevery card(?= (?:without (?:a )?price|with no price)\b)/gi, "cards")
    .replace(pattern, (match) => {
      const written = match.replace(/(?:'s|')?,?$/i, "");
      const target = targetFor(written);
      if (target === "ambiguous") {
        targets.push(
          ...([
            { kind: "deck", name: null },
            { kind: "wishlist", name: null },
          ] as const),
        );
        return " ";
      }
      if (!target) return match;
      targets.push(target);
      return " ";
    });
  const [of = open] = targets;
  if (of.kind === "open" && /^(?:open it|show it|how much is it)$/i.test(sentence)) return null;
  const found: (typeof topics)[number][0][] = [];
  let remaining = question.replace(/ +/g, " ").trim();
  for (const [topic, words] of topics) {
    const withoutTopic = remaining.replace(words, " ");
    if (remaining === withoutTopic) continue;
    // "Which cards have no price?" asks for a price view, with "cards" as its subject.
    if (topic === "size" && found.includes("missing-price")) {
      remaining = withoutTopic;
      continue;
    }
    found.push(topic);
    remaining = withoutTopic;
  }
  if (
    remaining
      .toLowerCase()
      .split(/ +/)
      .some((word) => word && !questionFillers.has(word))
  )
    return null;
  if (ambiguous || targets.length > 1 || found.length > 1) return "ambiguous";
  const [topic] = found;
  if (topic === "total" || topic === "cards" || topic === "missing-price") {
    return { kind: "price", of, view: topic === "missing-price" ? "missing" : topic };
  }
  if (topic) return { kind: "facts", about: topic, of };
  if (targets.length && /^(?:show|open|list|what(?:'s|s| is) (?:in|on))\b/i.test(sentence)) {
    return { kind: "facts", about: "list", of };
  }
  return null;
}

function parseCount(token: string): number {
  const lower = token.toLowerCase();
  if (lower === "a" || lower === "an" || lower === "another") return 1;
  if (/^(?:x\d+|\d+x?)$/.test(lower)) return Number(lower.replace("x", ""));
  return numbers.indexOf(lower) + 1;
}

/** `{ ref: null }` is a stated position we must refuse, not a literal card name. */
type ReferenceMatch = { ref: CardRef | null } | null;

function positionRef(value: string): ReferenceMatch {
  const numeric =
    /^(?:number |#)(\d+)$/i.exec(value) ?? /^(?:the )?(\d+)(?:st|nd|rd|th)(?: (?:card|one))?$/i.exec(value);
  if (numeric) {
    const position = Number(numeric[1]);
    return { ref: Number.isSafeInteger(position) && position > 0 ? { by: "result", position } : null };
  }
  const ordinal = /^the (\w+)(?: (card|one))?$/i.exec(value);
  if (ordinal) {
    const index = ordinals.indexOf(ordinal[1]!.toLowerCase());
    if (index >= 0) return { ref: { by: "result", position: index + 1 } };
    if (ordinal[2]) return { ref: null };
  }
  return null;
}

export function cardReference(value: string): ReferenceMatch {
  const trimmed = value.trim().replace(/^(?:(?:(?:a|an|the) )?(?:copy|copies) )?of /i, "");
  if (/^(?:it|that|this|that card|this card|that one|this one)$/i.test(trimmed)) return { ref: { by: "last" } };
  return positionRef(trimmed);
}

export const negatedOwnership =
  /\b(?:i\s+(?:do\s+not|don['’]t|never)\s+(?:own(?:ed)?|have)|not\s+(?:in\s+|from\s+)?my\s+collection|outside\s+(?:of\s+)?my\s+collection|not\s+owned|unowned)\b/iu;

export function readChatText(text: string, known: KnownNames): ChatIntent {
  const quotes: string[] = [];
  const normalized = text.trim().replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const polite = normalized
    .replace(/"[^"]*"|[^"]+/g, (part) => (part.startsWith('"') ? part : part.replace(/\s+/g, " ")))
    .replace(/[.?!]+$/, "")
    .trim()
    .replace(/^(?:please|can you|could you|hey)(?:[, ]+|$)/i, "");
  const cleaned = polite
    .replace(
      /^(?:please|can you|could you|would you|will you)[, ]+(?:please )?(?=(?:build|make|create|construct|finish|fill|complete|round out|put together|brew) )/i,
      "",
    )
    .replace(/^(?:i want|i'd like|i would like) to (?=(?:build|make|create|construct|brew|put together) )/i, "")
    .replace(/^(?:brew|put together) (?=(?:me )?(?:an? |my |new |\$|commander |edh )(?:.* )?deck\b)/i, "Build ")
    .replace(/^(?:i want|i'd like|i would like) to play (?=.+ as (?:my |the )?commander\b)/i, "Build a deck with ")
    .replace(/^(?:i want|i'd like|i would like) (?=(?:a|an) .*\bdeck\b)/i, "Build ");
  let listCollision = false;
  const unclear = (reason: Extract<ChatIntent, { kind: "unclear" }>["reason"] = "what"): ChatIntent => ({
    kind: "unclear",
    reason: listCollision ? "which-list" : reason,
    text: cleaned,
  });
  if (/[\uE000\uE001]/.test(cleaned)) return unclear();
  const sentence = cleaned.replace(/"([^"]*)"/g, (_, literal: string) => {
    quotes.push(literal);
    return "\uE000" + (quotes.length - 1) + "\uE001";
  });
  if (sentence.includes('"')) return unclear();
  if (negatedOwnership.test(sentence)) return { kind: "refuse", reason: "unowned" };

  const restore = (value: string) => value.replace(quoteToken, (_, index: string) => quotes[Number(index)] ?? "");
  const card = (value: string): CardRef | null => {
    const matched = cardReference(value);
    if (matched) return matched.ref;
    if (value.includes("\uE000") && !/^\uE000\d+\uE001$/.test(value)) return null;
    const name = restore(value);
    return name.trim() ? { by: "name", name } : null;
  };
  const cardIntent = (kind: "open" | "owned" | "cardPrice", value: string): ChatIntent => {
    const matched = cardReference(value);
    if (matched) return matched.ref ? { kind, card: matched.ref } : unclear("which-card");
    // The resolver checks the whole phrase first, including real names like An Offer You Can't Refuse.
    if (kind !== "open" && /^(?:a|an) /i.test(value) && !value.includes("\uE000")) {
      return { kind, card: { by: "name", name: value.slice(value.indexOf(" ") + 1) }, phrase: value };
    }
    const ref = card(value);
    return ref ? { kind, card: ref } : unclear("which-card");
  };

  const targetFor = (value: string): ChatTarget | "ambiguous" | null => {
    if (/^(?:here|this|it|my list)$/i.test(value)) return open;
    const bare = value.replace(/^(?:the|my|this) /i, "");
    for (const kind of targetKinds) {
      if (bare.toLowerCase() !== kind) continue;
      if (
        /^(my|the) /i.test(value) &&
        targetKinds.some((k) => known[nameLists[k]].some((title) => title.toLowerCase() === value.toLowerCase()))
      ) {
        listCollision = true;
        return "ambiguous";
      }
      return { kind, name: null };
    }
    const isList = / list$/i.test(bare);
    const name = restore(isList ? bare.replace(/ list$/i, "") : bare);
    const lowerName = name.toLowerCase();
    const matches = targetKinds.filter(
      (kind) =>
        (!isList || kind !== "binder") &&
        known[nameLists[kind]].some((candidate) => candidate.toLowerCase() === lowerName),
    );
    if (matches.length > 1) return "ambiguous";
    const [matchedKind] = matches;
    if (matchedKind) return { kind: matchedKind, name };
    // Both "Trade wishlist" and "my wishlist Trade" name the same target.
    const prefix = /^(deck|wishlist|binder) (.+)$/i.exec(bare);
    const suffix = /^(.+) (deck|wishlist|binder)$/i.exec(bare);
    if (prefix)
      return { kind: prefix[1]?.toLowerCase() as (typeof targetKinds)[number], name: restore(prefix[2] ?? "") };
    if (suffix)
      return { kind: suffix[2]?.toLowerCase() as (typeof targetKinds)[number], name: restore(suffix[1] ?? "") };
    return null;
  };

  /** "my Trade wishlist" or "all my decks"; a bare "Fiend Binder" is a card unless a binder has that name. */
  const namesWholeList = (value: string): boolean => {
    if (/^(?:my|this|the|all|every) (?:.* )?(?:deck|wishlist|binder)s?(?: .*)?$/i.test(value)) return true;
    const list = targetFor(value);
    if (!list || list === "ambiguous" || list.kind === "open" || !list.name) return false;
    const name = list.name.toLowerCase();
    return name !== value.toLowerCase() && known[nameLists[list.kind]].some((item) => item.toLowerCase() === name);
  };

  const except = /^don't add (.+), just show it$/i.exec(sentence)?.[1];
  if (except && !secondCommand.test(except) && !negation.test(except)) return cardIntent("open", except);
  if (/^(?:yes|ok|okay|apply it|do it|confirm|save it)$/i.test(sentence)) return unclear("use-buttons");
  if (/^(?:help|what can you do)$/i.test(sentence)) return { kind: "help" };
  if (negation.test(sentence) && !/^add not /i.test(sentence)) return unclear();
  if (
    /^(?:add|put|wishlist|remove|cut|delete|drop|take(?: out)?|set|swap|replace|trade|rename|make|create|start|new wishlist|build|construct|fill|finish|complete|round out) /i.test(
      sentence,
    ) &&
    secondCommand.test(sentence)
  )
    return unclear("one-at-a-time");
  if (/\b(?:win rate|matchups?|(?:my|our|deck's|match) record)\b/i.test(sentence))
    return { kind: "refuse", reason: "no-results" };
  if (
    /^(?:check|search|find|open|show|browse|visit|use)(?: for| me| the)? (?:ebay|tcgplayer|google|edhrec|moxfield|website|news|weather)(?:$| (?:for|prices?|today|in|on|at|about)\b)/i.test(
      sentence,
    ) ||
    /\b(?:on|from|via|using|check|search) (?:ebay|tcgplayer|google|edhrec|moxfield)\b|^(?:google|look up)\b| online$|\b(?:the|today's) (?:news|weather)\b/i.test(
      sentence,
    )
  ) {
    return { kind: "refuse", reason: "web" };
  }

  let match = /^(?:(?:make|create|start) (?:me )?(?:a )?(?:new )?wishlist (?:called|named) |new wishlist )(.+)$/i.exec(
    sentence,
  );
  if (match && !secondCommand.test(match[1] ?? "") && restore(match[1] ?? "").trim()) {
    return { kind: "makeWishlist", name: restore(match[1] ?? "") };
  }
  match = /^rename (.+) to (.+)$/i.exec(sentence);
  if (match) {
    const from = targetFor(match[1] ?? "");
    const to = restore(match[2] ?? "");
    if (from && from !== "ambiguous" && from.kind === "wishlist" && to.trim()) {
      return { kind: "renameWishlist", from: from.name, to };
    }
    return unclear();
  }

  match = changeVerb.exec(sentence);
  if (match) {
    const verb = match[1]?.toLowerCase() ?? "";
    let phrase = match[2] ?? "";
    let target: ChatTarget = verb === "wishlist" ? { kind: "wishlist", name: null } : open;
    // Strip trailing targets right to left, keeping the last one as the destination.
    const separators = [...phrase.matchAll(verb === "take" ? / out of /gi : / (?:to|in|on|from) /gi)].reverse();
    let hasTarget = false;
    let reachedQuantity = verb === "set" && setQuantity.test(phrase);
    for (const separator of separators) {
      if (reachedQuantity) break;
      const candidate = targetFor(phrase.slice(separator.index + separator[0].length));
      if (!candidate) continue;
      if (candidate === "ambiguous") return unclear();
      if (!hasTarget) target = candidate;
      hasTarget = true;
      phrase = phrase.slice(0, separator.index);
      reachedQuantity = verb === "set" && setQuantity.test(phrase);
    }
    if (verb === "take" && !hasTarget) {
      const taking = /^(.+) out$/i.exec(phrase)?.[1];
      if (!taking) return unclear();
      phrase = taking;
    }
    if (target.kind === "binder") return { kind: "refuse", reason: "binder-change" };
    const change = (...changes: ChatChange[]): ChatIntent => ({ kind: "change", target, changes });

    if (verb === "swap" || verb === "replace" || verb === "trade") {
      const pair = phrase.split(/ (?:for|with) /i);
      if (pair.length !== 2) return unclear();
      const remove = card(pair[0] ?? "");
      const add = card(pair[1] ?? "");
      return remove && add
        ? change({ op: "remove", card: remove, count: 1 }, { op: "add", card: add, count: 1 })
        : unclear("which-card");
    }
    if (verb === "set") {
      const quantity = setQuantity.exec(phrase);
      if (!quantity) return unclear();
      const zero = /^0+$/.test(quantity[2] ?? "");
      const count = parseCount(quantity[2] ?? "");
      const ref = card(quantity[1] ?? "");
      if (!ref || (!zero && (count < 1 || count > 10000))) return unclear();
      return zero ? change({ op: "remove", card: ref, count: null }) : change({ op: "set", card: ref, count });
    }

    const op = /^(?:remove|cut|delete|drop|take(?: out)?)$/.test(verb) ? "remove" : "add";
    if (op === "remove" && !hasTarget && namesWholeList(phrase)) return { kind: "refuse", reason: "delete-list" };
    const quantity = leadingCount.exec(phrase);
    const ref = card(quantity?.[2] ?? phrase);
    if (!ref) return unclear("which-card");
    if (!quantity) return change({ op, card: ref, count: op === "add" ? 1 : null });
    const count = parseCount(quantity[1] ?? "");
    if (count < 1 || count > 10000) return unclear();
    return change({ op, card: ref, count, phrase: restore(phrase) });
  }

  if (
    /^(?:build|create|make|construct|fill|finish|complete|round out) /i.test(sentence) &&
    (/\b(?:deck|from my collection)\b|\baround .+|^\S+(?: out)? this(?: |$)/i.test(sentence) ||
      /^build /i.test(sentence))
  ) {
    return { kind: "build", request: cleaned === polite ? text : cleaned };
  }

  // The build reader decides whether the rest names a commander or theme, and asks when it doesn't.
  match = /^(?:i want|i'd like|i would like) to play (.+)$/i.exec(sentence);
  if (
    match &&
    !cardReference(match[1] ?? "") &&
    !/^(?:with|against|it|this|that|these|those|them|my|magic|a game)\b|\b(?:in|into) (?:it|this|that|my|the|a|an)\b/i.test(
      match[1] ?? "",
    ) &&
    !secondCommand.test(sentence)
  )
    return { kind: "build", request: text };

  // A commander followed by build limits can be a complete brief without a leading verb.
  if (
    / as (?:my |the )?commander,? (?:bracket [1-5]\b|\$\d|budget\b)/i.test(sentence) &&
    !/^(?:can|could|would|should|will|is|are|do|does|what|why|how|who|which|show|find|compare|open|use|pick|choose)\b/i.test(
      sentence,
    ) &&
    !secondCommand.test(sentence)
  )
    return { kind: "build", request: `Build a deck with ${cleaned}` };

  match = /^and the (cheaper|dearer) one$/i.exec(sentence);
  if (match)
    return { kind: "compare", cards: null, pick: match[1]?.toLowerCase() === "cheaper" ? "cheaper" : "dearer" };
  match = /^(?:compare (.+?)(?: prices)?|which is (cheaper|dearer), (.+))$/i.exec(sentence);
  if (match) {
    const pick = match[2]?.toLowerCase() === "cheaper" ? "cheaper" : match[2] ? "dearer" : "both";
    const pair = (match[1] ?? match[3] ?? "").split(pick === "both" ? / and /i : / or /i);
    if (pair.length !== 2) return unclear("which-card");
    const left = card(pair[0] ?? "");
    const right = card(pair[1] ?? "");
    return left && right ? { kind: "compare", cards: [left, right], pick } : unclear("which-card");
  }

  const comparison = /^(?:is (.+) cheaper than (.+)|(.+) vs\.? (.+)|(.+) or (.+), which is cheaper)$/i.exec(sentence);
  if (comparison) {
    const left = card(comparison[1] ?? comparison[3] ?? comparison[5] ?? "");
    const right = card(comparison[2] ?? comparison[4] ?? comparison[6] ?? "");
    return left && right
      ? { kind: "compare", cards: [left, right], pick: comparison[3] ? "both" : "cheaper" }
      : unclear("which-card");
  }

  if (
    /^(?:how many cards do i (?:own|have)|(?:what|which) cards (?:do i (?:own|have)|are in my collection))$/i.test(
      sentence,
    )
  )
    return { kind: "ownedSize" };

  const names = targetKinds.flatMap((kind) => known[nameLists[kind]]);
  const quotedTargets = quotes.flatMap((name, index) =>
    names.some((candidate) => candidate.toLowerCase() === name.toLowerCase()) ? ["\uE000" + index + "\uE001"] : [],
  );
  const question = deckQuestion(sentence, [...names, ...quotedTargets], targetFor);
  if (question === "ambiguous") return unclear();
  if (question && (question.kind !== "price" || question.view !== "total" || question.of.kind !== "open")) {
    return question;
  }

  const pricedCard =
    /^(?:(?:how much|what) does (.+) cost|what(?:'s|s| is) (.+) worth|how much is (.+)|what(?:'s|s| is) the price of (.+)|what(?:'s|s| is) (.+?)'s price|what(?:'s|s| is) the going rate for (.+)|what would i pay for (.+))$/i
      .exec(sentence)
      ?.slice(1)
      .find(Boolean);
  if (pricedCard) {
    const of = targetFor(pricedCard);
    if (of === "ambiguous") return unclear();
    if (of && (of.kind !== "open" || !/^(?:it|this|that)$/i.test(pricedCard))) {
      return { kind: "price", of, view: "total" };
    }
    return cardIntent("cardPrice", pricedCard);
  }
  const priceLabel = /^(?:(.+) price|price (?:of )?(.+))$/i
    .exec(sentence)
    ?.slice(1)
    .find(Boolean)
    ?.replace(/'s$/i, "")
    .trim();
  if (
    priceLabel &&
    !/^(?:breakdown|(?:.* )?total|(?:what(?:'s|s| is)|show(?: me)?|give me|tell me) (?:the|a))$/i.test(priceLabel)
  ) {
    const of = targetFor(priceLabel);
    if (of === "ambiguous") return unclear();
    if (of) return { kind: "price", of, view: "total" };
    if (!/\b(?:on|in|for) (?:a|the|my|this) /i.test(priceLabel)) return cardIntent("cardPrice", priceLabel);
  }

  if (question) return question;

  match =
    /^(?:(?:do i|any idea if i|tell me if i) (?:already )?(?:have|own) (.+)|how many (.+) do i (?:own|have)|where (?:is|are) my (.+))$/i.exec(
      sentence,
    );
  if (match) {
    const written = (match[1] ?? match[2] ?? match[3] ?? "").replace(/^(?:cop(?:y|ies) of )+/i, "");
    return cardIntent("owned", written);
  }
  match =
    /^(?:find (?:cards named )?|search (?:for )?|look for |i'?m looking for |i am looking for |show (?:me |my )?(?:all )?(?:my )?(?:what |which )?)?(.+?) (?:(?:that )?i (?:already )?(?:own|have)|in my collection)(?: (.+))?$/i.exec(
      sentence,
    );
  if (match) {
    const written = [match[1], match[2]].filter(Boolean).join(" ");
    return {
      kind: "find",
      query: restore(written),
      owned: true,
      ...(written.includes("\uE000") ? { description: null } : {}),
    };
  }
  match =
    /^(?:find (?:cards named )?|search (?:for )?|look for |i'?m looking for |i am looking for |show (?:me (?:all )?)?my |show me all )(.+)$/i.exec(
      sentence,
    );
  if (match) {
    const query = restore(match[1] ?? "");
    const owned = /^show (?:me (?:all )?)?my /i.test(sentence);
    return query.trim() ? { kind: "find", query, owned } : unclear();
  }
  match = /^(?:give me |show me |what(?:'s|s| is) )?(?:the )?oracle text (?:for|of) (.+)$/i.exec(sentence);
  if (match) return cardIntent("open", match[1] ?? "");
  match = /^(?:open (.+)|show (?:me )?(.+?)(?: in detail)?|what does (.+) do|pull up (.+)|what about (.+))$/i.exec(
    sentence,
  );
  if (!match) {
    const query = restore(sentence);
    const description = readCardDescription(query);
    const startsWithLeftover = description.refine && query.toLowerCase().startsWith(description.refine.toLowerCase());
    if (description.filters.length && !description.name && !startsWithLeftover) {
      return { kind: "find", query, owned: false, description };
    }
    return unclear();
  }
  const written = match.slice(1).find(Boolean) ?? "";
  const of = targetFor(written);
  if (of === "ambiguous") return unclear();
  return of && of.kind !== "open" ? { kind: "facts", about: "list", of } : cardIntent("open", written);
}
