import type { RuleBook, RuleBookGlossaryEntry, RuleBookRule, RuleBookSection, RuleBookTopic } from "@mtg-tool/shared";
import {
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { readApiJson, writeApiJson } from "../api/client.js";
import {
  type AppRoute,
  type RuleBookTarget,
  ruleBookGlossaryHash,
  ruleBookRuleHash,
  ruleBookTopicHash,
} from "../navigation.js";
import { formatRuleBookDate } from "../shared/formatting.js";
import "./rule-book.css";

type RuleBookRoute = Extract<AppRoute, { view: "rule-book" }>;

type RuleBookReadResponse =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ready"; downloadedAt: string; book: RuleBook };

type RuleBookDownloadResponse = {
  state: "ready";
  downloadedAt: string;
  book: RuleBook;
  changed: boolean;
};

type SearchItem = {
  key: string;
  kind: "rule" | "glossary";
  label: string;
  href: string;
  displayText: string;
  haystack: string;
};

type SearchState =
  | { kind: "idle" }
  | { kind: "message"; text: string }
  | { kind: "results"; items: SearchItem[]; tokens: string[]; shown: number };

type ResolvedRoute = {
  section?: RuleBookSection;
  topic?: RuleBookTopic;
  rule?: RuleBookRule;
  sectionNumber?: string;
  glossary: boolean;
  glossaryIndex?: number;
  targetMatched: boolean;
};

type DownloadNotice = { kind: "status" | "error"; text: string };

const DOWNLOAD_ERROR = "The rules couldn't be downloaded. Check your internet connection and try again.";
const UNREADABLE_ERROR = "The saved rules can't be read. Download them again.";
const DOWNLOAD_HINT = "Wizards' official rules, about 1 MB. After this they work offline.";
const SOURCE_TEXT = "Source: Wizards of the Coast, magic.wizards.com/rules";

function findSection(book: RuleBook, number: string): RuleBookSection | undefined {
  return book.sections.find((section) => section.number === number);
}

function findTopic(book: RuleBook, number: string): { section: RuleBookSection; topic: RuleBookTopic } | undefined {
  for (const section of book.sections) {
    const topic = section.topics.find((candidate) => candidate.number === number);
    if (topic) return { section, topic };
  }
  return undefined;
}

function findRule(
  book: RuleBook,
  number: string,
): { section: RuleBookSection; topic: RuleBookTopic; rule: RuleBookRule } | undefined {
  for (const section of book.sections) {
    for (const topic of section.topics) {
      const rule = topic.rules.find((candidate) => candidate.number === number);
      if (rule) return { section, topic, rule };
    }
  }
  return undefined;
}

function resolveRoute(book: RuleBook, target: RuleBookTarget | undefined): ResolvedRoute | null {
  if (target?.kind === "glossary") {
    if (!target.term) return { glossary: true, targetMatched: true };
    const index = book.glossary.findIndex((entry) => entry.term === target.term);
    if (index < 0) return { glossary: true, targetMatched: false };
    return { glossary: true, glossaryIndex: index, targetMatched: true };
  }
  if (target?.kind === "topic") {
    const found = findTopic(book, target.number);
    if (found)
      return {
        section: found.section,
        topic: found.topic,
        sectionNumber: found.section.number,
        glossary: false,
        targetMatched: true,
      };
  }
  if (target?.kind === "rule") {
    const found = findRule(book, target.number);
    if (found)
      return {
        section: found.section,
        topic: found.topic,
        rule: found.rule,
        sectionNumber: found.section.number,
        glossary: false,
        targetMatched: true,
      };
  }
  const section = book.sections.find((candidate) => candidate.number === "1") ?? book.sections[0];
  const topic = section?.topics.find((candidate) => candidate.number === "100") ?? section?.topics[0];
  if (!section || !topic) return null;
  return { section, topic, sectionNumber: section.number, glossary: false, targetMatched: false };
}

function buildSearchItems(book: RuleBook): SearchItem[] {
  const items: SearchItem[] = [];
  for (const section of book.sections) {
    for (const topic of section.topics) {
      for (const rule of topic.rules) {
        const displayText = rule.examples.length
          ? `${rule.text} ${rule.examples.map((example) => `Example: ${example}`).join(" ")}`
          : rule.text;
        items.push({
          key: `rule-${rule.number}`,
          kind: "rule",
          label: rule.number,
          href: ruleBookRuleHash(rule.number),
          displayText,
          haystack: `${rule.number} ${displayText}`.toLowerCase(),
        });
      }
    }
  }
  for (const [index, entry] of book.glossary.entries()) {
    items.push({
      key: `glossary-${index}`,
      kind: "glossary",
      label: entry.term,
      href: ruleBookGlossaryHash(entry.term),
      displayText: entry.text,
      haystack: `${entry.term} ${entry.text}`.toLowerCase(),
    });
  }
  return items;
}

const RULE_BOOK_NUMBER = "\\d{3}(?:\\.\\d+[a-z]*)?";
const RULE_BOOK_LIST_SEPARATORS = [", and ", ", or ", " and ", " or ", ", "];

function ruleTargetHash(book: RuleBook, rawNumber: string): string | undefined {
  const number = rawNumber.toLowerCase();
  if (number.includes(".")) return findRule(book, number) ? ruleBookRuleHash(number) : undefined;
  return findTopic(book, number) ? ruleBookTopicHash(number) : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function RuleBookText({
  text,
  book,
  tokens = [],
  onNavigate,
}: {
  text: string;
  book: RuleBook;
  tokens?: readonly string[];
  onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  const parts: ReactNode[] = [];
  let key = 0;
  const highlight = (value: string): ReactNode => {
    if (!tokens.length) return value;
    const pattern = new RegExp(
      `(${tokens
        .slice()
        .sort((left, right) => right.length - left.length)
        .map(escapeRegExp)
        .join("|")})`,
      "gi",
    );
    const pieces = value.split(pattern);
    return pieces.map((piece, index) => (index % 2 === 1 ? <mark key={`mark-${key++}`}>{piece}</mark> : piece));
  };
  const pushPlain = (value: string) => {
    if (!value) return;
    const rendered = highlight(value);
    if (Array.isArray(rendered)) {
      for (const node of rendered) parts.push(node);
    } else parts.push(rendered);
  };
  const pushLink = (label: string, href: string) => {
    parts.push(
      <a
        key={`link-${key++}`}
        className="rule-book-text-link"
        href={href}
        onClick={(event) => onNavigate?.(event, href)}
      >
        {label}
      </a>,
    );
  };
  const pattern = /\b(?:rules?\s+\d{3}(?:\.\d+[a-z]*)?|section\s+\d{1,2})\b/gi;
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match.index > last) pushPlain(text.slice(last, match.index));
    const phrase = match[0];
    const ruleMatch = /^(rules?\s+)(\d{3}(?:\.\d+[a-z]*)?)$/i.exec(phrase);
    if (ruleMatch) {
      const prefix = ruleMatch[1]!;
      const firstNumber = ruleMatch[2]!;
      pushPlain(prefix);
      const firstHref = ruleTargetHash(book, firstNumber);
      if (firstHref) pushLink(firstNumber, firstHref);
      else pushPlain(firstNumber);
      let cursor = match.index + phrase.length;
      while (true) {
        const separator = RULE_BOOK_LIST_SEPARATORS.find((candidate) => text.startsWith(candidate, cursor));
        if (!separator) break;
        const rest = text.slice(cursor + separator.length);
        const numberMatch = new RegExp(`^(${RULE_BOOK_NUMBER})\\b`, "i").exec(rest);
        if (!numberMatch) break;
        const number = numberMatch[1]!;
        pushPlain(separator);
        const href = ruleTargetHash(book, number);
        if (href) pushLink(number, href);
        else pushPlain(number);
        cursor += separator.length + number.length;
      }
      last = cursor;
      pattern.lastIndex = Math.max(pattern.lastIndex, cursor);
      continue;
    }
    const sectionMatch = /^section\s+(\d{1,2})$/i.exec(phrase);
    let href: string | undefined;
    if (sectionMatch) {
      const section = findSection(book, sectionMatch[1]!);
      const firstTopic = section?.topics[0];
      if (firstTopic) href = ruleBookTopicHash(firstTopic.number);
    }
    if (href) pushLink(phrase, href);
    else pushPlain(phrase);
    last = match.index + phrase.length;
  }
  if (last < text.length) pushPlain(text.slice(last));
  return <>{parts}</>;
}

function RuleBookExamples({
  examples,
  book,
  onNavigate,
}: {
  examples: readonly string[];
  book: RuleBook;
  onNavigate?: (event: ReactMouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  return (
    <>
      {examples.map((example, index) => (
        <p className="rule-book-rule-example" key={index}>
          <span className="rule-book-rule-example-prefix">Example: </span>
          <RuleBookText text={example} book={book} onNavigate={onNavigate} />
        </p>
      ))}
    </>
  );
}

function GlossarySection({
  glossary,
  book,
  headingRef,
  entryRef,
  targetIndex,
  onNavigate,
}: {
  glossary: readonly RuleBookGlossaryEntry[];
  book: RuleBook;
  headingRef?: (element: HTMLHeadingElement | null) => void;
  entryRef?: (element: HTMLDivElement | null) => void;
  targetIndex?: number;
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  return (
    <section className="rule-book-glossary-section" aria-labelledby="rule-book-glossary-heading">
      <h2 id="rule-book-glossary-heading" ref={headingRef} tabIndex={-1} className="rule-book-topic-heading">
        Glossary
      </h2>
      <dl className="rule-book-glossary">
        {glossary.map((entry, index) => {
          const isTarget = targetIndex === index;
          return (
            <div
              className={`rule-book-glossary-entry${isTarget ? " rule-book-target" : ""}`}
              key={`${entry.term}-${index}`}
              ref={isTarget ? entryRef : undefined}
              tabIndex={-1}
              data-glossary-term={entry.term}
            >
              <dt>{entry.term}</dt>
              <dd>
                <RuleBookText text={entry.text} book={book} onNavigate={onNavigate} />
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

function TopicSection({
  topic,
  book,
  headingRef,
  ruleRef,
  targetRuleNumber,
  onNavigate,
}: {
  topic: RuleBookTopic;
  book: RuleBook;
  headingRef?: (element: HTMLHeadingElement | null) => void;
  ruleRef?: (element: HTMLElement | null) => void;
  targetRuleNumber?: string;
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, href: string) => void;
}) {
  return (
    <section className="rule-book-topic" aria-labelledby="rule-book-topic-heading">
      <h2 id="rule-book-topic-heading" ref={headingRef} tabIndex={-1} className="rule-book-topic-heading">
        {topic.number} {topic.title}
      </h2>
      <div className="rule-book-rules">
        {topic.rules.map((rule) => {
          const isTarget = targetRuleNumber === rule.number;
          return (
            <article
              key={rule.number}
              ref={isTarget ? ruleRef : undefined}
              tabIndex={-1}
              className={`rule-book-rule${isTarget ? " rule-book-target" : ""}`}
              data-rule-number={rule.number}
            >
              <p className="rule-book-rule-text">
                <span className="rule-book-rule-number">{rule.number}</span>{" "}
                <RuleBookText text={rule.text} book={book} onNavigate={onNavigate} />
              </p>
              <RuleBookExamples examples={rule.examples} book={book} onNavigate={onNavigate} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function routeTargetKey(target: RuleBookTarget | undefined): string {
  if (!target) return "";
  if (target.kind === "glossary") return `glossary:${target.term ?? ""}`;
  return `${target.kind}:${target.number}`;
}

export function RuleBookScreen({ route, writeToken }: { route: RuleBookRoute; writeToken: string }) {
  const [read, setRead] = useState<RuleBookReadResponse | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState<DownloadNotice | null>(null);
  const [query, setQuery] = useState("");
  const [searchState, setSearchState] = useState<SearchState>({ kind: "idle" });
  const [openSection, setOpenSection] = useState("1");
  const [targetNonce, setTargetNonce] = useState(0);
  const targetRef = useRef<HTMLElement | null>(null);
  const contentsRef = useRef<HTMLElement | null>(null);
  const activeTopicRef = useRef<HTMLAnchorElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    readApiJson<RuleBookReadResponse>("/api/rule-book", { signal: controller.signal })
      .then((response) => {
        if (!controller.signal.aborted) setRead(response);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRead({ state: "unreadable" });
      });
    return () => controller.abort();
  }, []);

  const book = read?.state === "ready" ? read.book : undefined;
  const resolved = useMemo(() => (book ? resolveRoute(book, route.target) : null), [book, route.target]);
  const searchItems = useMemo(() => (book ? buildSearchItems(book) : []), [book]);

  useEffect(() => {
    if (resolved?.sectionNumber) setOpenSection(resolved.sectionNumber);
  }, [resolved?.sectionNumber]);

  const targetKey = routeTargetKey(route.target);
  const targetMatched = resolved?.targetMatched ?? false;

  useEffect(() => {
    setSearchState({ kind: "idle" });
    setTargetNonce((value) => value + 1);
  }, [targetKey]);

  useEffect(() => {
    if (!book || !route.target) return;
    if (!targetMatched) {
      if (route.target.kind === "glossary") window.scrollTo({ top: 0, left: 0 });
      return;
    }
    const element = targetRef.current;
    if (!element) return;
    const topbarHeight = document.querySelector<HTMLElement>(".topbar")?.getBoundingClientRect().height ?? 0;
    const top = Math.max(0, window.scrollY + element.getBoundingClientRect().top - topbarHeight - 12);
    window.scrollTo({ top, left: 0 });
    element.focus({ preventScroll: true });
  }, [book, targetKey, targetMatched, targetNonce, route.target]);

  useEffect(() => {
    const container = contentsRef.current;
    const topicLink = activeTopicRef.current;
    if (!container || !topicLink || container.scrollHeight <= container.clientHeight) return;
    const top = topicLink.offsetTop;
    const bottom = top + topicLink.offsetHeight;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (bottom > container.scrollTop + container.clientHeight)
      container.scrollTop = bottom - container.clientHeight;
  }, [resolved?.topic?.number, resolved?.glossary, openSection, searchState.kind]);

  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setNotice(null);
    try {
      const result = await writeApiJson<RuleBookDownloadResponse>("/api/rule-book/download", {
        method: "POST",
        body: {},
        writeToken,
      });
      // An unchanged book keeps its identity, so the page does not jump back to a linked rule.
      if (result.changed || !book) setRead({ state: "ready", downloadedAt: result.downloadedAt, book: result.book });
      setNotice(result.changed ? null : { kind: "status", text: "These are the newest rules." });
    } catch {
      setNotice({ kind: "error", text: DOWNLOAD_ERROR });
    } finally {
      setDownloading(false);
    }
  };

  const runSearch = () => {
    if (!book) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchState({ kind: "idle" });
      return;
    }
    if (/^\d+(?:\.\d+[a-z]*)?$/i.test(trimmed)) {
      const number = trimmed.toLowerCase();
      const exists = number.includes(".") ? Boolean(findRule(book, number)) : Boolean(findTopic(book, number));
      if (!exists) {
        setSearchState({ kind: "message", text: `No rule ${trimmed}.` });
        return;
      }
      setSearchState({ kind: "idle" });
      const hash = number.includes(".") ? ruleBookRuleHash(number) : ruleBookTopicHash(number);
      if (window.location.hash === hash) setTargetNonce((value) => value + 1);
      else window.location.hash = hash;
      return;
    }
    const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    const items = searchItems.filter((item) => tokens.every((word) => item.haystack.includes(word)));
    if (items.length === 0) {
      setSearchState({ kind: "message", text: `Nothing found for "${trimmed}".` });
      return;
    }
    setSearchState({ kind: "results", items, tokens, shown: 100 });
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    runSearch();
  };

  const followHash = (event: ReactMouseEvent<HTMLAnchorElement>, hash: string) => {
    if (searchState.kind !== "idle") setSearchState({ kind: "idle" });
    if (window.location.hash === hash) {
      event.preventDefault();
      setTargetNonce((value) => value + 1);
    }
  };

  const targetRuleNumber =
    route.target?.kind === "rule" && resolved?.rule?.number === route.target.number ? route.target.number : undefined;
  const isRuleTarget = targetRuleNumber !== undefined;
  const isTopicTarget = route.target?.kind === "topic" && resolved?.targetMatched === true;
  const isGlossaryHeadingTarget =
    route.target?.kind === "glossary" && resolved?.glossaryIndex === undefined && resolved?.targetMatched === true;
  const isGlossaryTermTarget = route.target?.kind === "glossary" && resolved?.glossaryIndex !== undefined;

  return (
    <section className="rule-book-screen" aria-labelledby="rule-book-title" aria-busy={read === null}>
      <header className="rule-book-head">
        <div className="rule-book-head-copy">
          <h1 id="rule-book-title">Rule book</h1>
          {read?.state === "ready" && (
            <p className="rule-book-date">Rules from {formatRuleBookDate(read.book.effectiveDate)}.</p>
          )}
          {read?.state === "missing" && <p className="rule-book-hint">{DOWNLOAD_HINT}</p>}
          {read?.state === "unreadable" && (
            <p className="rule-book-error" role="alert">
              {UNREADABLE_ERROR}
            </p>
          )}
          {read?.state === "unreadable" && <p className="rule-book-hint">{DOWNLOAD_HINT}</p>}
          {notice &&
            (notice.kind === "error" ? (
              <p className="rule-book-error" role="alert">
                {notice.text}
              </p>
            ) : (
              <p className="rule-book-notice" role="status">
                {notice.text}
              </p>
            ))}
        </div>
        {read && (
          <div className="rule-book-actions">
            {read.state === "ready" ? (
              <button type="button" className="secondary-button" disabled={downloading} onClick={() => void download()}>
                {downloading ? "Downloading" : "Check for new rules"}
              </button>
            ) : (
              <button type="button" className="primary-button" disabled={downloading} onClick={() => void download()}>
                {downloading ? "Downloading" : "Download the rule book"}
              </button>
            )}
          </div>
        )}
      </header>

      {book && (
        <form className="rule-book-search" role="search" onSubmit={submitSearch}>
          <label className="visually-hidden" htmlFor="rule-book-search">
            Search the rules
          </label>
          <input
            id="rule-book-search"
            type="search"
            placeholder="Search the rules"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (searchState.kind !== "idle") setSearchState({ kind: "idle" });
            }}
          />
        </form>
      )}

      {book && resolved && searchState.kind !== "idle" && (
        <section className="rule-book-search-results" aria-label="Rule book search results">
          {searchState.kind === "message" ? (
            <p className="rule-book-search-message" role="status">
              {searchState.text}
            </p>
          ) : (
            <>
              <p className="rule-book-search-count" role="status">
                {searchState.items.length} {searchState.items.length === 1 ? "result" : "results"}
              </p>
              <ol className="rule-book-result-list">
                {searchState.items.slice(0, searchState.shown).map((item) => (
                  <li className="rule-book-result" key={item.key}>
                    <a
                      className="rule-book-result-link"
                      href={item.href}
                      onClick={(event) => followHash(event, item.href)}
                    >
                      <RuleBookText text={item.label} book={book} tokens={searchState.tokens} onNavigate={followHash} />
                    </a>
                    <p className="rule-book-result-text">
                      <RuleBookText
                        text={item.displayText}
                        book={book}
                        tokens={searchState.tokens}
                        onNavigate={followHash}
                      />
                    </p>
                  </li>
                ))}
              </ol>
              {searchState.shown < searchState.items.length && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() =>
                    setSearchState((current) =>
                      current.kind === "results" ? { ...current, shown: current.shown + 100 } : current,
                    )
                  }
                >
                  Show more
                </button>
              )}
            </>
          )}
        </section>
      )}

      {book && resolved && searchState.kind === "idle" && (
        <div className="rule-book-layout">
          <nav className="rule-book-contents" aria-label="Rule book contents" ref={contentsRef}>
            {book.sections.map((section) => {
              const open = section.number === openSection;
              const topicListId = `rule-book-topics-${section.number}`;
              const firstTopic = section.topics[0];
              return (
                <div className="rule-book-section" key={section.number}>
                  <button
                    type="button"
                    className="rule-book-section-button"
                    aria-expanded={open}
                    aria-controls={open ? topicListId : undefined}
                    onClick={() => {
                      if (!firstTopic) return;
                      const hash = ruleBookTopicHash(firstTopic.number);
                      if (searchState.kind !== "idle") setSearchState({ kind: "idle" });
                      if (window.location.hash === hash) setTargetNonce((value) => value + 1);
                      else window.location.hash = hash;
                    }}
                  >
                    {section.number}. {section.title}
                  </button>
                  {open && (
                    <div className="rule-book-topics" id={topicListId}>
                      {section.topics.map((topic) => {
                        const current = resolved.glossary === false && resolved.topic?.number === topic.number;
                        const hash = ruleBookTopicHash(topic.number);
                        return (
                          <a
                            key={topic.number}
                            ref={current ? activeTopicRef : undefined}
                            className="rule-book-topic-link"
                            href={hash}
                            aria-current={current ? "page" : undefined}
                            onClick={(event) => followHash(event, hash)}
                          >
                            {topic.number} {topic.title}
                          </a>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            <a
              ref={resolved.glossary ? activeTopicRef : undefined}
              className="rule-book-glossary-link"
              href={ruleBookGlossaryHash()}
              aria-current={resolved.glossary ? "page" : undefined}
              onClick={(event) => followHash(event, ruleBookGlossaryHash())}
            >
              Glossary
            </a>
          </nav>

          <div className="rule-book-content">
            {resolved.glossary ? (
              <GlossarySection
                glossary={book.glossary}
                book={book}
                headingRef={(element) => {
                  if (isGlossaryHeadingTarget) targetRef.current = element;
                }}
                entryRef={(element) => {
                  if (isGlossaryTermTarget) targetRef.current = element;
                }}
                targetIndex={isGlossaryTermTarget ? resolved.glossaryIndex : undefined}
                onNavigate={followHash}
              />
            ) : resolved.topic ? (
              <TopicSection
                topic={resolved.topic}
                book={book}
                headingRef={(element) => {
                  if (isTopicTarget) targetRef.current = element;
                }}
                ruleRef={(element) => {
                  if (isRuleTarget) targetRef.current = element;
                }}
                targetRuleNumber={targetRuleNumber}
                onNavigate={followHash}
              />
            ) : null}
          </div>
        </div>
      )}

      <p className="rule-book-source">{SOURCE_TEXT}</p>
    </section>
  );
}
