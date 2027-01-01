import { describe, expect, it } from "vitest";
import { parseRuleBook } from "./rule-book.js";

interface FixtureOptions {
  ruleCount?: number;
  glossaryCount?: number;
  omitDate?: boolean;
  omitContentsGlossary?: boolean;
  omitClosingGlossary?: boolean;
  bodySectionTitle?: string;
  bodyTopicTitle?: string;
  omitBodySection?: boolean;
  omitBodyTopic?: boolean;
}

function fixtureLines(options: FixtureOptions = {}): string[] {
  const ruleCount = options.ruleCount ?? 2_020;
  const glossaryCount = options.glossaryCount ?? 320;
  const bodySectionTitle = options.bodySectionTitle ?? "Additional Rules";
  const effectiveDate = options.omitDate ? "" : "These rules are effective as of November 6, 2026.";
  const lines: string[] = [
    "Magic: The Gathering Comprehensive Rules",
    "",
    effectiveDate,
    "",
    "Introduction",
    "",
    "An authored rule text for parser tests.",
    "",
    "Contents",
    "",
    "1. Game Concepts",
    "100. General",
    "101. The Magic Golden Rules",
    "7. Additional Rules",
    "701. Keyword Actions",
    "702. Keyword Abilities",
    "704. State-Based Actions",
    "",
    ...(options.omitContentsGlossary ? [] : ["Glossary", " "]),
    "Credits",
    " ",
  ];
  // Body repeats the section and topic headings before the rules.
  const bodyLines: string[] = [
    "1. Game Concepts",
    "",
    "100. General",
    "",
    "100.1. A rule with an example and a continuation.",
    "Example: First authored example.",
    "     The continuation joins the example before it.",
    "100.1a A subrule named With Care. See rule 704.5aa and section 7.",
    "",
    "100.2. A second rule.",
    "Unknown continuation joins the rule before it.",
    "",
  ];
  for (let number = 3; number <= ruleCount; number += 1) bodyLines.push(`100.${number}. Generated rule ${number}.`, "");
  bodyLines.push(
    "101. The Magic Golden Rules",
    "",
    "101.1. Cards take precedence over these rules.",
    "Example: An authored example about cards.",
    "     A second continuation joins that example.",
    "",
    "7. Additional Rules",
    "",
    "701. Keyword Actions",
    "",
    "701.1. An action is performed.",
    "",
    "702. Keyword Abilities",
    "",
    "702.19. This rule has a keyword.",
    "702.19b A subrule with two letters later.",
    "",
    "704. State-Based Actions",
    "",
    "704.5. State-based actions are checked.",
    "704.5aa A subrule with two letters.",
    "",
  );
  if (options.omitBodySection) bodyLines.splice(bodyLines.indexOf("7. Additional Rules"));
  const bodySectionIndex = bodyLines.indexOf("7. Additional Rules");
  if (bodySectionIndex >= 0) bodyLines[bodySectionIndex] = `7. ${bodySectionTitle}`;
  if (options.bodyTopicTitle) {
    const bodyTopicIndex = bodyLines.indexOf("702. Keyword Abilities");
    if (bodyTopicIndex >= 0) bodyLines[bodyTopicIndex] = `702. ${options.bodyTopicTitle}`;
  }
  if (options.omitBodyTopic) bodyLines.splice(bodyLines.indexOf("702. Keyword Abilities"), 4);
  const glossaryLines: string[] = [
    ...(options.omitClosingGlossary ? [] : ["Glossary", ""]),
    "Abandon",
    "To turn a face-up ongoing scheme card face down. See rule 701.1.",
    "",
    "Ability",
    "1. Text on an object.",
    "2. An activated or triggered ability. See rule 100.2.",
    "",
  ];
  for (let number = 1; number <= glossaryCount; number += 1) {
    glossaryLines.push(`Term ${number}`, `Definition for Term ${number}. See section 7.`, "");
  }
  glossaryLines.push("Zone-Change Triggers", "Trigger events that change zones. See rule 704.5aa.", "");
  const closing = ["Credits", "", "Authored credits.", "", effectiveDate, ""];
  return [...lines, ...bodyLines, ...glossaryLines, ...closing];
}

const fixture = (options?: FixtureOptions) => fixtureLines(options).join("\r\n");

describe("parseRuleBook", () => {
  it("parses sections, topics, rules, examples, continuations and the glossary", () => {
    const book = parseRuleBook(`\uFEFF${fixture()}`);
    expect(book).not.toBeNull();
    expect(book!.effectiveDate).toBe("2026-11-06");
    expect(book!.sections.map((section) => [section.number, section.title])).toEqual([
      ["1", "Game Concepts"],
      ["7", "Additional Rules"],
    ]);
    expect(book!.sections[0]!.topics.map((topic) => [topic.number, topic.title])).toEqual([
      ["100", "General"],
      ["101", "The Magic Golden Rules"],
    ]);
    const general = book!.sections[0]!.topics[0]!;
    expect(general.rules[0]).toEqual({
      number: "100.1",
      text: "A rule with an example and a continuation.",
      examples: ["First authored example. The continuation joins the example before it."],
    });
    expect(general.rules[1]).toEqual({
      number: "100.1a",
      text: "A subrule named With Care. See rule 704.5aa and section 7.",
      examples: [],
    });
    expect(general.rules[2]).toEqual({
      number: "100.2",
      text: "A second rule. Unknown continuation joins the rule before it.",
      examples: [],
    });
    expect(book!.sections[0]!.topics[1]!.rules[0]!.examples).toEqual([
      "An authored example about cards. A second continuation joins that example.",
    ]);
    const stateBased = book!.sections[1]!.topics.find((topic) => topic.number === "704")!;
    expect(stateBased.rules.find((rule) => rule.number === "704.5aa")).toEqual({
      number: "704.5aa",
      text: "A subrule with two letters.",
      examples: [],
    });
    expect(book!.glossary[0]).toEqual({
      term: "Abandon",
      text: "To turn a face-up ongoing scheme card face down. See rule 701.1.",
    });
    expect(book!.glossary[1]).toEqual({
      term: "Ability",
      text: "1. Text on an object. 2. An activated or triggered ability. See rule 100.2.",
    });
    expect(book!.glossary.at(-1)).toEqual({
      term: "Zone-Change Triggers",
      text: "Trigger events that change zones. See rule 704.5aa.",
    });
  });

  it("returns null when the effective date is missing", () => {
    expect(parseRuleBook(fixture({ omitDate: true }))).toBeNull();
  });

  it("returns null when the required Glossary markers are missing", () => {
    expect(parseRuleBook(fixture({ omitContentsGlossary: true }))).toBeNull();
    expect(parseRuleBook(fixture({ omitClosingGlossary: true }))).toBeNull();
  });

  it("accepts different body titles and shows the body's title", () => {
    const book = parseRuleBook(fixture({ bodySectionTitle: "Other Rules", bodyTopicTitle: "Other Abilities" }));
    expect(book).not.toBeNull();
    expect(book!.sections[1]!.title).toBe("Other Rules");
    expect(book!.sections[1]!.topics.find((topic) => topic.number === "702")?.title).toBe("Other Abilities");
  });

  it("returns null when the body section or topic numbers do not match the contents", () => {
    expect(parseRuleBook(fixture({ omitBodySection: true }))).toBeNull();
  });

  it("returns null when a contents topic has no body", () => {
    expect(parseRuleBook(fixture({ omitBodyTopic: true }))).toBeNull();
  });

  it("returns null with fewer than 2,000 rules or fewer than 300 glossary terms", () => {
    expect(parseRuleBook(fixture({ ruleCount: 200 }))).toBeNull();
    expect(parseRuleBook(fixture({ glossaryCount: 10 }))).toBeNull();
  });

  it("returns null for text that is not a rule book", () => {
    expect(parseRuleBook("")).toBeNull();
    expect(parseRuleBook("These rules are effective as of November 6, 2026.")).toBeNull();
  });
});
