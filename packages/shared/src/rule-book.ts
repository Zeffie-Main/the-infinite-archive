export interface RuleBookRule {
  number: string;
  text: string;
  examples: string[];
}

export interface RuleBookTopic {
  number: string;
  title: string;
  rules: RuleBookRule[];
}

export interface RuleBookSection {
  number: string;
  title: string;
  topics: RuleBookTopic[];
}

export interface RuleBookGlossaryEntry {
  term: string;
  text: string;
}

export interface RuleBook {
  effectiveDate: string;
  sections: RuleBookSection[];
  glossary: RuleBookGlossaryEntry[];
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const MINIMUM_RULES = 2_000;
const MINIMUM_GLOSSARY_TERMS = 300;

function parseEffectiveDate(text: string): string | null {
  const match = /These rules are effective as of ([A-Za-z]+) (\d{1,2}), (\d{4})\./i.exec(text);
  if (!match) return null;
  const monthIndex = MONTHS.findIndex((month) => month.toLowerCase() === match[1]!.toLowerCase());
  if (monthIndex < 0) return null;
  const day = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, monthIndex, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== monthIndex || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

interface ContentsSection {
  number: string;
  title: string;
  topics: Array<{ number: string; title: string }>;
}

function parseContents(lines: readonly string[], start: number, end: number): ContentsSection[] | null {
  const sections: ContentsSection[] = [];
  let last:
    | { kind: "section"; section: ContentsSection }
    | { kind: "topic"; topic: ContentsSection["topics"][number] }
    | null = null;
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    const topicMatch = /^(\d{3})\.\s+(.+)$/.exec(line);
    if (topicMatch) {
      const section = sections.at(-1);
      if (!section) return null;
      const topic = { number: topicMatch[1]!, title: topicMatch[2]!.trim() };
      section.topics.push(topic);
      last = { kind: "topic", topic };
      continue;
    }
    const sectionMatch = /^(\d+)\.\s+(.+)$/.exec(line);
    if (sectionMatch) {
      const section: ContentsSection = {
        number: sectionMatch[1]!,
        title: sectionMatch[2]!.trim(),
        topics: [],
      };
      sections.push(section);
      last = { kind: "section", section };
      continue;
    }
    // An unknown line belongs to the item before it rather than disappearing.
    if (!last) return null;
    if (last.kind === "topic") last.topic.title = `${last.topic.title} ${line}`.trim();
    else last.section.title = `${last.section.title} ${line}`.trim();
  }
  if (sections.length === 0) return null;
  if (sections.some((section) => section.topics.length === 0)) return null;
  return sections;
}

interface BodyRule extends RuleBookRule {
  examples: string[];
}

interface BodyTopic extends RuleBookTopic {
  rules: BodyRule[];
}

interface BodySection extends RuleBookSection {
  topics: BodyTopic[];
}

function parseBody(lines: readonly string[], start: number, end: number): BodySection[] | null {
  const sections: BodySection[] = [];
  let currentSection: BodySection | null = null;
  let currentTopic: BodyTopic | null = null;
  let currentRule: BodyRule | null = null;
  let lastKind: "section" | "topic" | "rule" | "example" | null = null;
  for (let index = start; index < end; index += 1) {
    const raw = lines[index]!;
    const line = raw.trim();
    if (!line) continue;

    const ruleMatch = /^(\d{3}\.\d+[a-z]*)(?:\.)?\s+(.*)$/.exec(line);
    if (ruleMatch) {
      if (!currentTopic) return null;
      currentRule = { number: ruleMatch[1]!, text: ruleMatch[2]!.trim(), examples: [] };
      currentTopic.rules.push(currentRule);
      lastKind = "rule";
      continue;
    }

    const exampleMatch = /^Example:\s*(.*)$/.exec(line);
    if (exampleMatch) {
      if (!currentRule) return null;
      currentRule.examples.push(exampleMatch[1]!.trim());
      lastKind = "example";
      continue;
    }

    const topicMatch = /^(\d{3})\.\s+(.+)$/.exec(line);
    if (topicMatch) {
      if (!currentSection) return null;
      currentTopic = { number: topicMatch[1]!, title: topicMatch[2]!.trim(), rules: [] };
      currentSection.topics.push(currentTopic);
      currentRule = null;
      lastKind = "topic";
      continue;
    }

    const sectionMatch = /^(\d+)\.\s+(.+)$/.exec(line);
    if (sectionMatch) {
      currentSection = { number: sectionMatch[1]!, title: sectionMatch[2]!.trim(), topics: [] };
      sections.push(currentSection);
      currentTopic = null;
      currentRule = null;
      lastKind = "section";
      continue;
    }

    // Continuation or unrecognized lines always join the preceding item.
    if (lastKind === "example" && currentRule && currentRule.examples.length > 0) {
      currentRule.examples[currentRule.examples.length - 1] =
        `${currentRule.examples[currentRule.examples.length - 1]} ${line}`.trim();
    } else if (lastKind === "rule" && currentRule) {
      currentRule.text = `${currentRule.text} ${line}`.trim();
    } else if (lastKind === "topic" && currentTopic) {
      currentTopic.title = `${currentTopic.title} ${line}`.trim();
    } else if (lastKind === "section" && currentSection) {
      currentSection.title = `${currentSection.title} ${line}`.trim();
    } else return null;
  }
  return sections;
}

function sameContents(contents: readonly ContentsSection[], body: readonly BodySection[]): boolean {
  if (contents.length !== body.length) return false;
  return contents.every((section, sectionIndex) => {
    const bodySection = body[sectionIndex]!;
    if (bodySection.number !== section.number) return false;
    if (bodySection.topics.length !== section.topics.length) return false;
    return section.topics.every((topic, topicIndex) => bodySection.topics[topicIndex]!.number === topic.number);
  });
}

function parseGlossary(lines: readonly string[], start: number, end: number): RuleBookGlossaryEntry[] {
  const entries: RuleBookGlossaryEntry[] = [];
  let current: { term: string; parts: string[] } | null = null;
  const finish = () => {
    if (!current) return;
    entries.push({ term: current.term, text: current.parts.join(" ").trim() });
    current = null;
  };
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!.trim();
    if (!line) {
      finish();
      continue;
    }
    if (!current) current = { term: line, parts: [] };
    else current.parts.push(line);
  }
  finish();
  return entries;
}

/**
 * Parses Wizards' Comprehensive Rules text. It is a reader only: it never
 * interprets a rule or decides legality. Any missing or inconsistent part
 * rejects the whole document rather than showing a partial rule book.
 */
export function parseRuleBook(text: string): RuleBook | null {
  const effectiveDate = parseEffectiveDate(text);
  if (!effectiveDate) return null;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const trimmed = lines.map((line) => line.trim());
  const contentsStart = trimmed.indexOf("Contents");
  if (contentsStart < 0) return null;

  const contentsEnd = trimmed.findIndex((line, index) => index > contentsStart && line === "Glossary");
  if (contentsEnd < 0) return null;
  const creditsStart = trimmed.findIndex((line, index) => index > contentsEnd && line === "Credits");
  if (creditsStart < 0) return null;
  const glossaryStart = trimmed.findIndex((line, index) => index > creditsStart && line === "Glossary");
  if (glossaryStart < 0) return null;
  const glossaryEnd = trimmed.findIndex((line, index) => index > glossaryStart && line === "Credits");
  if (glossaryEnd < 0) return null;

  const contents = parseContents(lines, contentsStart + 1, contentsEnd);
  if (!contents) return null;
  const body = parseBody(lines, creditsStart + 1, glossaryStart);
  if (!body || !sameContents(contents, body)) return null;

  const sections: RuleBookSection[] = body.map((section) => ({
    number: section.number,
    title: section.title,
    topics: section.topics.map((topic) => ({
      number: topic.number,
      title: topic.title,
      rules: topic.rules.map((rule) => ({
        number: rule.number,
        text: rule.text,
        examples: rule.examples,
      })),
    })),
  }));
  const ruleCount = sections.reduce(
    (total, section) => total + section.topics.reduce((count, topic) => count + topic.rules.length, 0),
    0,
  );
  if (ruleCount < MINIMUM_RULES) return null;

  const glossary = parseGlossary(lines, glossaryStart + 1, glossaryEnd);
  if (glossary.length < MINIMUM_GLOSSARY_TERMS) return null;

  return { effectiveDate, sections, glossary };
}
