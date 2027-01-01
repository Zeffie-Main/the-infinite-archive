import type { AnyOfFilter, CollectionLanguage, ManaValueOperator, SearchFilter } from "./explorer-filters.js";

/**
 * Scryfall-style search syntax for the Collection search bar.
 *
 * Two stages: `parseScryfallSearch` turns text into a syntax tree and never
 * throws (bad input becomes explicit error terms), then `planSearch`
 * maps that tree onto the filters the Collection and Cards reads can apply.
 * Anything it cannot apply becomes an `unsupported` chip carrying a reason;
 * nothing is dropped silently, because "unknown stays explicit".
 */

export type SearchOperator = ":" | "=" | "!=" | "<" | "<=" | ">" | ">=";
export type SearchSpan = { start: number; end: number };
export type SearchValue = { kind: "word" | "quoted" | "regex"; text: string };

export type SearchTerm =
  | { kind: "name"; value: SearchValue; exact: boolean; span: SearchSpan }
  | { kind: "field"; keyword: string; operator: SearchOperator; value: SearchValue; span: SearchSpan }
  | { kind: "error"; message: string; span: SearchSpan };

export type SearchNode =
  | { type: "term"; term: SearchTerm; span: SearchSpan }
  | { type: "not"; node: SearchNode; span: SearchSpan }
  | { type: "and"; nodes: SearchNode[]; span: SearchSpan }
  | { type: "or"; nodes: SearchNode[]; span: SearchSpan };

export interface SearchChip {
  /** Stable for a given source span, so React keys survive re-parsing. */
  id: string;
  /** Exactly what the user typed for this term. */
  source: string;
  span: SearchSpan;
  status: "applied" | "unsupported";
  /** Short human wording of what the chip does ("type contains creature"). */
  label: string;
  /** Present on unsupported chips: why the term is not applied. */
  reason?: string;
}

export interface SearchPlan {
  /** Plain-text name search, same semantics as the pre-syntax search box. */
  nameQuery: string;
  /** Structured filters to merge with the filter panel's. */
  filters: Array<SearchFilter | AnyOfFilter>;
  chips: SearchChip[];
  /** True when the text used anything beyond plain name words. */
  structured: boolean;
}

/** Collection requests accept 24 filters in total; leave room for the panel's. */
export const MAX_SEARCH_FILTERS = 12;

type Token =
  | { type: "lparen" | "rparen" | "or"; span: SearchSpan }
  | { type: "not"; span: SearchSpan }
  | { type: "term"; raw: string; span: SearchSpan; unterminated: boolean };

const OPERATOR_CHARS = new Set([":", "=", "<", ">", "!"]);

function lex(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "(") {
      tokens.push({ type: "lparen", span: { start: i, end: i + 1 } });
      i += 1;
    } else if (ch === ")") {
      tokens.push({ type: "rparen", span: { start: i, end: i + 1 } });
      i += 1;
    } else if (ch === "-" && i + 1 < input.length && !/[\s)]/.test(input[i + 1] as string)) {
      tokens.push({ type: "not", span: { start: i, end: i + 1 } });
      i += 1;
    } else {
      const start = i;
      let unterminated = false;
      while (i < input.length) {
        const c = input[i] as string;
        if (/\s/.test(c) || c === ")") break;
        const previous = i === start ? "" : (input[i - 1] as string);
        const opensValue = i === start || OPERATOR_CHARS.has(previous);
        if (opensValue && (c === '"' || c === "'" || c === "/")) {
          const close = findClosing(input, i, c);
          if (close === -1) {
            unterminated = true;
            i = input.length;
          } else {
            i = close + 1;
          }
        } else {
          i += 1;
        }
      }
      const raw = input.slice(start, i);
      tokens.push({ type: "term", raw, span: { start, end: i }, unterminated });
    }
  }
  return resolveConnectives(tokens);
}

const isKeywordTerm = (token: Token | undefined) =>
  token?.type === "lparen" || token?.type === "rparen" || (token?.type === "term" && TERM_PATTERN.test(token.raw));

/**
 * OR/AND are connectives when written in capitals, or in lowercase only between
 * keyword terms. Elsewhere they are name words, so "Sword of Fire and Ice" and
 * "Fire or Ice" still search by name.
 */
function resolveConnectives(tokens: Token[]): Token[] {
  const resolved: Token[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== "term" || !/^(or|and)$/i.test(token.raw)) return void resolved.push(token);
    const connective =
      token.raw === token.raw.toUpperCase() || (isKeywordTerm(tokens[index - 1]) && isKeywordTerm(tokens[index + 1]));
    if (!connective) resolved.push(token);
    else if (token.raw.toUpperCase() === "OR") resolved.push({ type: "or", span: token.span });
  });
  return resolved;
}

function findClosing(input: string, open: number, quote: string): number {
  for (let j = open + 1; j < input.length; j += 1) {
    if (input[j] === "\\") j += 1;
    else if (input[j] === quote) return j;
  }
  return -1;
}

const TERM_PATTERN = /^([A-Za-z][A-Za-z_]*)(!=|<=|>=|:|=|<|>)([\s\S]+)$/;

function readValue(text: string): { value: SearchValue; unterminated: boolean } {
  const first = text[0];
  if ((first === '"' || first === "'") && text.length >= 2 && text.endsWith(first)) {
    return { value: { kind: "quoted", text: text.slice(1, -1).replace(/\\(["'\\])/g, "$1") }, unterminated: false };
  }
  // "//" joins a split card's faces; only a longer /text/ is a regex.
  if (first === "/" && text.length > 2 && text.endsWith("/")) {
    return { value: { kind: "regex", text: text.slice(1, -1) }, unterminated: false };
  }
  return { value: { kind: "word", text }, unterminated: first === '"' || first === "'" || first === "/" };
}

function parseTerm(token: Extract<Token, { type: "term" }>): SearchTerm {
  const { raw, span } = token;
  if (token.unterminated) {
    return { kind: "error", message: "This term has an opening quote or slash with no closing one.", span };
  }
  const exact = raw.startsWith("!") && raw.length > 1;
  if (exact) {
    const { value } = readValue(raw.slice(1));
    return { kind: "name", value, exact: true, span };
  }
  const match = TERM_PATTERN.exec(raw);
  if (match) {
    const { value } = readValue(match[3] as string);
    return {
      kind: "field",
      keyword: (match[1] as string).toLowerCase(),
      operator: match[2] as SearchOperator,
      value,
      span,
    };
  }
  // "Circle of Protection: Red" style words (key with nothing after it) stay name text.
  const { value } = readValue(raw);
  return { kind: "name", value, exact: false, span };
}

export function parseScryfallSearch(input: string): SearchNode[] {
  const tokens = lex(input);
  let position = 0;
  const errors: SearchNode[] = [];
  const fail = (message: string, span: SearchSpan): SearchNode => ({
    type: "term",
    term: { kind: "error", message, span },
    span,
  });
  const peek = () => tokens[position];
  const covering = (nodes: SearchNode[], fallback: SearchSpan): SearchSpan =>
    nodes.length === 0
      ? fallback
      : { start: (nodes[0] as SearchNode).span.start, end: (nodes[nodes.length - 1] as SearchNode).span.end };

  function parseOr(depth: number): SearchNode | null {
    const branches: SearchNode[] = [];
    for (;;) {
      const branch = parseAnd(depth);
      if (branch) branches.push(branch);
      const next = peek();
      if (next?.type !== "or") break;
      position += 1;
      const after = peek();
      if (!branch || !after || after.type === "or" || after.type === "rparen") {
        errors.push(fail("OR needs a search term on both sides.", next.span));
        if (!after || after.type === "rparen") break;
      }
    }
    if (branches.length === 0) return null;
    if (branches.length === 1) return branches[0] as SearchNode;
    return { type: "or", nodes: branches, span: covering(branches, { start: 0, end: 0 }) };
  }

  function parseAnd(depth: number): SearchNode | null {
    const nodes: SearchNode[] = [];
    for (;;) {
      const next = peek();
      if (!next || next.type === "or" || next.type === "rparen") break;
      const node = parseUnary(depth);
      if (node) nodes.push(node);
    }
    if (nodes.length === 0) return null;
    if (nodes.length === 1) return nodes[0] as SearchNode;
    return { type: "and", nodes, span: covering(nodes, { start: 0, end: 0 }) };
  }

  function parseUnary(depth: number): SearchNode | null {
    const token = tokens[position];
    if (!token) return null;
    position += 1;
    if (token.type === "term") return { type: "term", term: parseTerm(token), span: token.span };
    if (token.type === "not") {
      const inner = parseUnary(depth);
      if (!inner) return fail("A leading - needs a search term after it.", token.span);
      return { type: "not", node: inner, span: { start: token.span.start, end: inner.span.end } };
    }
    if (token.type === "lparen") {
      const inner = parseOr(depth + 1);
      const close = peek();
      let end = inner ? inner.span.end : token.span.end;
      if (close?.type === "rparen") {
        position += 1;
        end = close.span.end;
      } else {
        errors.push(fail("This ( has no matching ).", token.span));
      }
      if (!inner) return fail("These parentheses are empty.", { start: token.span.start, end });
      // Re-span so removing the chip also removes the parentheses.
      return { ...inner, span: { start: token.span.start, end } } as SearchNode;
    }
    // A stray ")" or "OR" that no group consumed.
    return fail(
      token.type === "rparen" ? "This ) has no matching (." : "OR needs a search term on both sides.",
      token.span,
    );
  }

  const roots: SearchNode[] = [];
  while (position < tokens.length) {
    const node = parseOr(0);
    if (node) roots.push(node);
    const stray = peek();
    if (stray?.type === "rparen") {
      position += 1;
      roots.push(fail("This ) has no matching (.", stray.span));
    }
  }
  return [...roots, ...errors].sort((a, b) => a.span.start - b.span.start);
}

// ---------------------------------------------------------------------------
// Planning: syntax tree -> Collection filters + chips
// ---------------------------------------------------------------------------

type FieldResult =
  | { ok: true; label: string; filter: SearchFilter }
  | { ok: true; label: string; name: string }
  | { ok: false; reason: string };

const COLOR_LETTERS = new Set(["w", "u", "b", "r", "g"]);
const COLOR_WORDS: Record<string, string> = {
  white: "w",
  blue: "u",
  black: "b",
  red: "r",
  green: "g",
  azorius: "wu",
  dimir: "ub",
  rakdos: "br",
  gruul: "rg",
  selesnya: "gw",
  orzhov: "wb",
  izzet: "ur",
  golgari: "bg",
  boros: "rw",
  simic: "gu",
  bant: "gwu",
  esper: "wub",
  grixis: "ubr",
  jund: "brg",
  naya: "rgw",
  abzan: "wbg",
  jeskai: "urw",
  sultai: "bgu",
  mardu: "rwb",
  temur: "gur",
};
const LANGUAGES: Record<string, CollectionLanguage> = {
  en: "en",
  english: "en",
  es: "es",
  spanish: "es",
  fr: "fr",
  french: "fr",
  de: "de",
  german: "de",
  it: "it",
  italian: "it",
  pt: "pt",
  portuguese: "pt",
  ja: "ja",
  jp: "ja",
  japanese: "ja",
  ko: "ko",
  kr: "ko",
  korean: "ko",
  ru: "ru",
  russian: "ru",
};
const RARITIES: Record<string, "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus"> = {
  c: "common",
  common: "common",
  u: "uncommon",
  uncommon: "uncommon",
  r: "rare",
  rare: "rare",
  m: "mythic",
  mythic: "mythic",
  s: "special",
  special: "special",
  b: "bonus",
  bonus: "bonus",
};
const FINISHES: Record<string, "nonfoil" | "foil" | "etched"> = { nonfoil: "nonfoil", foil: "foil", etched: "etched" };
const MANA_VALUE_OPERATORS: Record<SearchOperator, ManaValueOperator> = {
  ":": "eq",
  "=": "eq",
  "!=": "ne",
  "<": "lt",
  "<=": "lte",
  ">": "gt",
  ">=": "gte",
};
const MANA_VALUE_SYMBOL: Record<ManaValueOperator, string> = { eq: "=", ne: "≠", lt: "<", lte: "≤", gt: ">", gte: "≥" };

/** Keywords Scryfall has that this tool cannot filter on yet, with what is missing. */
const KNOWN_UNSUPPORTED: Record<string, string> = {
  m: "mana cost filtering isn't available in search yet",
  mana: "mana cost filtering isn't available in search yet",
  fo: "full Oracle text search isn't supported yet",
  pow: "power and toughness aren't filterable yet",
  power: "power and toughness aren't filterable yet",
  tou: "power and toughness aren't filterable yet",
  toughness: "power and toughness aren't filterable yet",
  loy: "loyalty isn't filterable yet",
  loyalty: "loyalty isn't filterable yet",
  f: "format legality search isn't supported yet",
  format: "format legality search isn't supported yet",
  legal: "format legality search isn't supported yet",
  banned: "format legality search isn't supported yet",
  restricted: "format legality search isn't supported yet",
  usd: "current-price filtering isn't supported in search yet",
  eur: "current-price filtering isn't supported in search yet",
  tix: "current-price filtering isn't supported in search yet",
  a: "artist search isn't supported yet",
  artist: "artist search isn't supported yet",
  ft: "flavor text search isn't supported yet",
  flavor: "flavor text search isn't supported yet",
  wm: "watermark search isn't supported yet",
  watermark: "watermark search isn't supported yet",
  border: "border search isn't supported yet",
  frame: "frame search isn't supported yet",
  game: "game availability search isn't supported yet",
  in: "'in' (appears in set/game) search isn't supported yet",
  cn: "collector number search isn't supported yet",
  number: "collector number search isn't supported yet",
  year: "release date search isn't supported yet",
  date: "release date search isn't supported yet",
  layout: "layout search isn't supported yet",
  produces: "mana production search isn't supported yet",
  devotion: "devotion search isn't supported yet",
  order: "result ordering syntax isn't supported yet — use the Sort by menu",
  unique: "'unique' isn't supported yet",
  prefer: "'prefer' isn't supported yet",
  direction: "result ordering syntax isn't supported yet — use the Sort by menu",
  otag: "Tagger tags aren't available yet",
  function: "Tagger tags aren't available yet",
  art: "Tagger tags aren't available yet",
  atag: "Tagger tags aren't available yet",
};

const SINGLE = new Set([":", "="]);

function quoted(text: string): string {
  return /\s/.test(text) ? `"${text}"` : text;
}

type IdentityColor = "W" | "U" | "B" | "R" | "G";

function colorsFrom(text: string): IdentityColor[] | null {
  const value = text.toLowerCase();
  if (value === "c" || value === "colorless") return [];
  const named = COLOR_WORDS[value];
  const letters = (named ?? value).split("");
  if (letters.length === 0 || !letters.every((letter) => COLOR_LETTERS.has(letter))) return null;
  return [...new Set(letters.map((letter) => letter.toUpperCase() as IdentityColor))];
}

function mapField(term: Extract<SearchTerm, { kind: "field" }>, negated: boolean): FieldResult {
  const { keyword, operator, value } = term;
  const text = value.text.trim();
  const not = negated ? ({ negated: true } as const) : {};
  const prefix = negated ? "not " : "";
  const unsupported = (reason: string): FieldResult => ({ ok: false, reason });
  if (text === "") return unsupported("this keyword needs a value after it");
  if (value.kind === "regex") return unsupported("regular-expression search isn't supported yet");

  switch (keyword) {
    case "name":
    case "n":
      return negated || !SINGLE.has(operator)
        ? unsupported("only name:word is supported — excluding or comparing names isn't yet")
        : { ok: true, label: `name contains ${quoted(text)}`, name: text };
    case "t":
    case "type": {
      if (!SINGLE.has(operator)) return unsupported("type supports only t:word");
      return {
        ok: true,
        label: `${prefix}type contains ${quoted(text)}`,
        filter: { kind: "type-line", value: text, ...not },
      };
    }
    case "o":
    case "oracle": {
      if (!SINGLE.has(operator)) return unsupported("oracle text supports only o:word");
      return {
        ok: true,
        label: `${prefix}Oracle text contains ${quoted(text)}`,
        filter: { kind: "oracle-text", value: text, ...not },
      };
    }
    case "id":
    case "identity":
    case "ci":
    case "commander": {
      const colors = colorsFrom(text);
      if (!colors) return unsupported(`'${text}' isn't a color or guild/shard name I know yet`);
      // Scryfall reads id:wub as "fits in a WUB deck", i.e. identity within those colors.
      const mode =
        operator === ":" || operator === "<="
          ? "at-most"
          : operator === "=" || operator === "!="
            ? "exact"
            : operator === ">="
              ? "including"
              : null;
      if (!mode) return unsupported("strict < and > color comparisons aren't supported yet");
      const flip = operator === "!=" ? !negated : negated;
      const shown = colors.length === 0 ? "colorless" : colors.join("");
      const wording = mode === "at-most" ? "within" : mode === "exact" ? "exactly" : "including";
      return {
        ok: true,
        label: `${flip ? "not " : ""}identity ${wording} ${shown}`,
        filter: { kind: "color-identity", mode, colors, ...(flip ? { negated: true as const } : {}) },
      };
    }
    case "c":
    case "color": {
      const colors = colorsFrom(text);
      if (!colors) return unsupported(`'${text}' isn't a color or guild/shard name I know yet (c:m isn't supported)`);
      // Scryfall reads c:rg as "at least red and green"; c:c is colorless, so a bare colon with no colors is exact.
      const mode =
        operator === ":" && colors.length === 0
          ? "exact"
          : operator === ":" || operator === ">="
            ? "including"
            : operator === "=" || operator === "!="
              ? "exact"
              : operator === "<="
                ? "at-most"
                : null;
      if (!mode) return unsupported("strict < and > color comparisons aren't supported yet");
      const flip = operator === "!=" ? !negated : negated;
      const shown = colors.length === 0 ? "colorless" : colors.join("");
      const wording = mode === "at-most" ? "within" : mode === "exact" ? "exactly" : "including";
      return {
        ok: true,
        label: `${flip ? "not " : ""}color ${wording} ${shown} (single-faced cards)`,
        filter: { kind: "card-color", mode, colors, ...(flip ? { negated: true as const } : {}) },
      };
    }
    case "mv":
    case "cmc":
    case "manavalue": {
      if (!/^\d+(\.\d+)?$/.test(text)) return unsupported("mana value must be a number (even/odd isn't supported yet)");
      const amount = Number(text);
      if (!(amount <= 1_000_000)) return unsupported("mana value is too large");
      const op = MANA_VALUE_OPERATORS[operator];
      return {
        ok: true,
        label: `${prefix}mana value ${MANA_VALUE_SYMBOL[op]} ${amount}`,
        filter: { kind: "mana-value", operator: op, value: amount, ...not },
      };
    }
    case "r":
    case "rarity": {
      const rarity = RARITIES[text.toLowerCase()];
      if (!rarity) return unsupported(`'${text}' isn't a rarity I know`);
      if (operator !== ":" && operator !== "=" && operator !== "!=") {
        return unsupported("rarity comparisons like r>=rare aren't supported yet");
      }
      const flip = operator === "!=" ? !negated : negated;
      return {
        ok: true,
        label: `${flip ? "not " : ""}rarity ${rarity}`,
        filter: { kind: "rarity", value: rarity, ...(flip ? { negated: true as const } : {}) },
      };
    }
    case "s":
    case "set":
    case "e":
    case "edition": {
      if (!/^[a-z0-9]{1,20}$/i.test(text)) return unsupported("a set code is letters and digits only");
      if (operator !== ":" && operator !== "=" && operator !== "!=") return unsupported("set supports only s:code");
      const flip = operator === "!=" ? !negated : negated;
      return {
        ok: true,
        label: `${flip ? "not " : ""}set ${text.toUpperCase()}`,
        filter: { kind: "set", value: text, ...(flip ? { negated: true as const } : {}) },
      };
    }
    case "l":
    case "lang":
    case "language": {
      const language = LANGUAGES[text.toLowerCase()];
      if (!language) return unsupported(`'${text}' isn't a language the Collection tracks`);
      if (!SINGLE.has(operator)) return unsupported("language supports only lang:code");
      return {
        ok: true,
        label: `${prefix}language ${language}`,
        filter: { kind: "language", value: language, ...not },
      };
    }
    case "is": {
      const finish = FINISHES[text.toLowerCase()];
      if (!finish || !SINGLE.has(operator)) {
        return unsupported(`is:${text} isn't supported yet (only is:foil, is:nonfoil and is:etched)`);
      }
      return { ok: true, label: `${prefix}finish ${finish}`, filter: { kind: "finish", value: finish, ...not } };
    }
    default: {
      const known = KNOWN_UNSUPPORTED[keyword];
      return unsupported(known ?? `'${keyword}:' isn't a search keyword I recognize`);
    }
  }
}

type Leaf = { label: string; filter: SearchFilter };

/** Branches of an OR group, or the reason it cannot be applied (names, nested groups and unsupported terms). */
function orBranches(node: SearchNode): Leaf[][] | string {
  const leaf = (term: SearchNode, negated: boolean): Leaf | string => {
    if (term.type !== "term") return "OR branches can only hold plain terms and AND groups";
    if (term.term.kind === "error") return term.term.message;
    if (term.term.kind === "name") return "card names inside OR aren't supported yet";
    const mapped = mapField(term.term, negated);
    if (!mapped.ok) return `${term.term.keyword}${term.term.operator}${term.term.value.text}: ${mapped.reason}`;
    return "name" in mapped
      ? "card names inside OR aren't supported yet"
      : { label: mapped.label, filter: mapped.filter };
  };
  const branchOf = (branch: SearchNode): Leaf[] | string => {
    const parts = branch.type === "and" ? branch.nodes : [branch];
    const leaves: Leaf[] = [];
    for (const part of parts) {
      const found = part.type === "not" ? leaf(part.node, true) : leaf(part, false);
      if (typeof found === "string") return found;
      leaves.push(found);
    }
    return leaves;
  };
  const collect = (current: SearchNode): SearchNode[] =>
    current.type === "or" ? current.nodes.flatMap(collect) : [current];
  const branches: Leaf[][] = [];
  for (const branch of collect(node)) {
    const leaves = branchOf(branch);
    if (typeof leaves === "string") return leaves;
    branches.push(leaves);
  }
  return branches.length > 6 || branches.some((branch) => branch.length > 6)
    ? "OR groups are limited to 6 branches of 6 terms"
    : branches;
}

function sourceOf(input: string, span: SearchSpan): string {
  return input.slice(span.start, span.end);
}

export function planSearch(input: string): SearchPlan {
  const names: string[] = [];
  const filters: Array<SearchFilter | AnyOfFilter> = [];
  const chips: SearchChip[] = [];
  let structured = false;

  const push = (span: SearchSpan, status: SearchChip["status"], label: string, reason?: string) => {
    structured = true;
    chips.push({
      id: `${span.start}-${span.end}`,
      source: sourceOf(input, span),
      span,
      status,
      label,
      ...(reason ? { reason } : {}),
    });
  };
  const reject = (span: SearchSpan, reason: string) => push(span, "unsupported", sourceOf(input, span), reason);

  const visit = (node: SearchNode, negated: boolean) => {
    if (node.type === "and") {
      if (negated) return reject(node.span, "negating a group isn't supported yet");
      for (const child of node.nodes) visit(child, false);
    } else if (node.type === "or") {
      if (negated) return reject(node.span, "negating a group isn't supported yet");
      const grouped = orBranches(node);
      if (typeof grouped === "string") return reject(node.span, grouped);
      if (filters.length >= MAX_SEARCH_FILTERS) {
        return reject(node.span, `only ${MAX_SEARCH_FILTERS} search filters can be applied at once`);
      }
      filters.push({ kind: "any-of", branches: grouped.map((branch) => branch.map((leaf) => leaf.filter)) });
      push(node.span, "applied", grouped.map((branch) => branch.map((leaf) => leaf.label).join(" and ")).join(" OR "));
    } else if (node.type === "not") {
      if (negated || node.node.type !== "term") return reject(node.span, "negating a group isn't supported yet");
      visit(node.node, true);
    } else {
      const { term } = node;
      if (term.kind === "error") return reject(term.span, term.message);
      if (term.kind === "name") {
        if (negated) return reject(node.span, "excluding card names isn't supported yet");
        if (term.exact) return reject(node.span, "exact-name search (!name) isn't supported yet");
        if (term.value.kind === "regex") return reject(node.span, "regular-expression search isn't supported yet");
        names.push(term.value.text);
        return;
      }
      const result = mapField(term, negated);
      if (!result.ok) return reject(node.span, result.reason);
      if ("name" in result) {
        names.push(result.name);
        return push(node.span, "applied", result.label);
      }
      if (filters.length >= MAX_SEARCH_FILTERS) {
        return reject(node.span, `only ${MAX_SEARCH_FILTERS} search filters can be applied at once`);
      }
      filters.push(result.filter);
      push(node.span, "applied", result.label);
    }
  };

  for (const node of parseScryfallSearch(input)) visit(node, false);
  return { nameQuery: names.join(" ").trim(), filters, chips, structured };
}

/** Text left after deleting one chip's span, ready to put back in the search box. */
export function removeSearchSpan(input: string, span: SearchSpan): string {
  return `${input.slice(0, span.start)} ${input.slice(span.end)}`.replace(/\s+/g, " ").trim();
}

/** Plain-words label for a search-derived filter, for filter-panel chips that must show one. */
export function describeSearchFilter(filter: SearchFilter | AnyOfFilter): string {
  if (filter.kind === "any-of") {
    return filter.branches.map((branch) => branch.map(describeSearchFilter).join(" and ")).join(" OR ");
  }
  const not = filter.negated ? "not " : "";
  switch (filter.kind) {
    case "type-line":
      return `${not}type contains ${quoted(filter.value)}`;
    case "oracle-text":
      return `${not}Oracle text contains ${quoted(filter.value)}`;
    case "rarity":
      return `${not}rarity ${filter.value}`;
    case "set":
      return `${not}set ${filter.value.toUpperCase()}`;
    case "finish":
      return `${not}finish ${filter.value}`;
    case "booster":
      return `${not}booster ${filter.value}`;
    case "language":
      return `${not}language ${filter.value}`;
    case "mana-value":
      return `${not}mana value ${MANA_VALUE_SYMBOL[filter.operator]} ${filter.value}`;
    case "color-identity":
      return `${not}identity ${filter.mode} ${filter.colors.join("") || "colorless"}`;
    case "card-color":
      return `${not}color ${filter.mode} ${filter.colors.join("") || "colorless"} (single-faced cards)`;
  }
}
