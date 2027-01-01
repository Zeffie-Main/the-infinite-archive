import {
  deckListResponseSchema,
  localAiActionSchema,
  localAiStatusSchema,
  namedCollectionOverviewSchema,
  wishlistListResponseSchema,
} from "@mtg-tool/shared";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { CardView } from "../cards/card-view.js";
import { collectionPublicationChangedEvent } from "../collection/collection-publication-signal.js";
import { AddToDeckAction } from "../decks/add-to-deck.js";
import type { DeckSaveState } from "../decks/edit-buffer.js";
import type { DeckEditorActions } from "../decks/deck-screen-types.js";
import { localImageSource } from "../image-source.js";
import type { AppRoute } from "../navigation.js";
import { ContextMenu } from "../shared/context-menu.js";
import { Icon } from "../shared/icons.js";
import { answerChat } from "./answer.js";
import type {
  ChatAnswer,
  ChatBlock,
  ChatCard,
  ChatContext,
  ChatPlace,
  ChatTableRow,
  ComparedCard,
} from "./answer-types.js";
import { answerWish, buildReply, nameReply } from "./build-answers.js";
import type { ChatIntent, KnownNames } from "./intent.js";
import { intentFromAction } from "./local-ai-intent.js";
import { cardReference, readChatText } from "./read-text.js";
import "./chat.css";

type ChatLists = {
  decks: { id: string; name: string }[];
  wishlists: { id: string; name: string }[];
  binders: { id: string; name: string }[];
};

const emptyLists: ChatLists = { decks: [], wishlists: [], binders: [] };

type UserMessage = { id: number; role: "user"; text: string };
type AnswerMessage = { id: number; role: "assistant"; blocks: ChatBlock[] };
type ErrorMessage = {
  id: number;
  role: "error";
  text: string;
  retryIntent: ChatIntent | null;
  retryText: string;
};
type ChatMessage = UserMessage | AnswerMessage | ErrorMessage;

type ViewCard = { oracleId: string; printingId?: string; finish?: ChatCard["finish"] };
type ReviewState = "pending" | "running" | "confirmed" | "cancelled" | "failed";
type UndoState = "pending" | "running" | "done" | "failed";
type ChatThreadContext = {
  cards: ChatCard[];
  results?: ChatCard[];
  lastQuestion?: "owned" | "cardPrice";
  compared: [ComparedCard, ComparedCard] | null;
  buildQuestions?: ChatAnswer["buildQuestions"];
  nameQuestion?: ChatAnswer["nameQuestion"];
  placeKey?: string;
};
type StoredThread = {
  number: number;
  messages: ChatMessage[];
  draft: string;
  context: ChatThreadContext;
  reviewStates: Record<string, ReviewState>;
  undoStates: Record<string, UndoState>;
};

const emptyThreadContext = (): ChatThreadContext => ({ cards: [], compared: null });

function threadTitle(messages: readonly ChatMessage[], draft: string): string {
  const first = messages.find((message): message is UserMessage => message.role === "user")?.text;
  const text = (first ?? draft).trim().replace(/\s+/g, " ");
  if (!text) return "";
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
}

function threadIsBlank(messages: readonly ChatMessage[], draft: string): boolean {
  return messages.length === 0 && draft.trim() === "";
}

function placeFromRoute(route: AppRoute, deckSaveState: DeckSaveState | undefined): ChatPlace {
  if (route.view === "decks") {
    if (route.preconId) return { kind: "precon", preconId: route.preconId };
    if (route.deckId) {
      return { kind: "deck", deckId: route.deckId, unsaved: (deckSaveState ?? "idle") !== "idle" };
    }
    return null;
  }
  if (route.view === "wishlist") {
    return route.wishlistId ? { kind: "wishlist", wishlistId: route.wishlistId } : null;
  }
  if (route.view === "collection") {
    if (route.scope === "named" && route.collectionId) return { kind: "binder", collectionId: route.collectionId };
    if (route.scope === "main") return { kind: "binder", collectionId: null };
  }
  return null;
}

function placeName(place: ChatPlace, lists: ChatLists): string {
  if (!place) return "";
  if (place.kind === "deck") return lists.decks.find((deck) => deck.id === place.deckId)?.name ?? "";
  if (place.kind === "wishlist")
    return lists.wishlists.find((wishlist) => wishlist.id === place.wishlistId)?.name ?? "";
  if (place.kind === "binder") {
    if (!place.collectionId) return "Main collection";
    return lists.binders.find((binder) => binder.id === place.collectionId)?.name ?? "";
  }
  return "";
}

function knownFromLists(lists: ChatLists): KnownNames {
  return {
    decks: lists.decks.map((deck) => deck.name),
    wishlists: lists.wishlists.map((wishlist) => wishlist.name),
    binders: lists.binders.map((binder) => binder.name),
  };
}

function localAiOpen(
  place: ChatPlace,
  lists: ChatLists,
): { kind: "deck" | "wishlist" | "binder"; name: string } | null {
  if (!place) return null;
  const kind = place.kind === "precon" ? "deck" : place.kind;
  const name = placeName(place, lists);
  if (!name || name.length > 120) return null;
  const names = kind === "deck" ? lists.decks : kind === "wishlist" ? lists.wishlists : lists.binders;
  const known = names.find((item) => item.name === name);
  return known ? { kind, name: known.name } : null;
}

function localAiNames(lists: ChatLists): { decks: string[]; wishlists: string[]; binders: string[] } {
  const names = (items: readonly { name: string }[]) =>
    items
      .map((item) => item.name)
      .filter((name) => name.length <= 120)
      .slice(0, 50);
  return { decks: names(lists.decks), wishlists: names(lists.wishlists), binders: names(lists.binders) };
}

async function readList<T>(url: string, signal: AbortSignal, parse: (body: unknown) => T, fallback: T): Promise<T> {
  try {
    const body = await readApiJson<unknown>(url, { signal });
    if (signal.aborted) return fallback;
    return parse(body);
  } catch (error) {
    if (signal.aborted || (error as Error).name === "AbortError") throw error;
    return fallback;
  }
}

function cardsFromAnswer(answer: ChatAnswer): ChatCard[] {
  const blockCards = answer.blocks.flatMap((block) => (block.kind === "cards" ? block.cards : []));
  if (blockCards.length > 0) return blockCards;
  const tableCards = answer.blocks.flatMap((block) =>
    block.kind === "table" ? block.rows.flatMap((row) => (row.card ? [row.card] : [])) : [],
  );
  if (tableCards.length > 0) return tableCards;
  return answer.about ?? [];
}

function ChatCardThumb({ printingId }: { printingId?: string }) {
  const [face, setFace] = useState<-1 | 0 | null>(printingId ? -1 : null);
  if (!printingId || face === null) return <div className="chat-thumb chat-thumb--empty" aria-hidden="true" />;
  return (
    <div className="chat-thumb" aria-hidden="true">
      <img
        src={localImageSource(printingId, face, "small")}
        alt=""
        draggable={false}
        onError={() => setFace(face === -1 ? 0 : null)}
      />
    </div>
  );
}

function ChatTableRows({
  caption,
  rows,
  total,
  onOpenCard,
}: {
  caption?: string;
  rows: ChatTableRow[];
  total?: { label: string; value: string };
  onOpenCard: (card: ChatCard, opener: HTMLButtonElement) => void;
}) {
  const shares = rows.map((row) =>
    typeof row.share === "number" && Number.isFinite(row.share) && row.share > 0 ? row.share : 0,
  );
  const maxShare = Math.max(0, ...shares);
  return (
    <>
      {caption && <div className="chat-table-caption">{caption}</div>}
      {rows.map((row, index) => {
        const card = row.card;
        const valueCard = row.valueCard;
        return (
          <div className="chat-row chat-table-row" key={`${row.label}-${index}`}>
            <div className="chat-table-label">
              {card ? (
                <button
                  type="button"
                  className="chat-card-name"
                  onClick={(event) => onOpenCard(card, event.currentTarget)}
                >
                  {row.label}
                </button>
              ) : (
                <span>{row.label}</span>
              )}
              {shares[index]! > 0 && (
                <span className="chat-table-bar" aria-hidden="true">
                  <span style={{ width: `${maxShare > 0 ? Math.min(100, (shares[index]! / maxShare) * 100) : 0}%` }} />
                </span>
              )}
            </div>
            {valueCard ? (
              <button
                type="button"
                className="chat-table-value chat-card-name"
                onClick={(event) => onOpenCard(valueCard, event.currentTarget)}
              >
                {row.value}
              </button>
            ) : (
              <span className="chat-table-value">{row.value}</span>
            )}
          </div>
        );
      })}
      {total && (
        <div className="chat-row chat-table-total">
          <span className="chat-table-label">{total.label}</span>
          <span className="chat-table-value">{total.value}</span>
        </div>
      )}
    </>
  );
}

function ChatTable({
  block,
  onOpenCard,
}: {
  block: Extract<ChatBlock, { kind: "table" }>;
  onOpenCard: (card: ChatCard, opener: HTMLButtonElement) => void;
}) {
  return (
    <div className="chat-box">
      <ChatTableRows caption={block.caption} rows={block.rows} total={block.total} onOpenCard={onOpenCard} />
    </div>
  );
}

export function ChatPanel({
  route,
  deckSaveState,
  firstRun = false,
  writeToken = "",
  deckEditorActionsRef,
}: {
  route: AppRoute;
  deckSaveState?: DeckSaveState;
  firstRun?: boolean;
  writeToken?: string;
  deckEditorActionsRef?: RefObject<DeckEditorActions | null>;
}) {
  const [open, setOpen] = useState(false);
  const [playtestOpen, setPlaytestOpen] = useState(false);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [looking, setLooking] = useState<string | null>(null);
  const [lists, setLists] = useState<ChatLists>(emptyLists);
  const [menuRect, setMenuRect] = useState<{ top: number; right: number; bottom: number } | null>(null);
  const [viewCard, setViewCard] = useState<ViewCard | null>(null);
  const [reviewStates, setReviewStates] = useState<Record<string, ReviewState>>({});
  const [undoStates, setUndoStates] = useState<Record<string, UndoState>>({});
  const [inputFocusEndTick, setInputFocusEndTick] = useState(0);
  const [threads, setThreads] = useState<StoredThread[]>([]);
  const [writingCount, setWritingCount] = useState(0);
  const [threadNumber, setThreadNumber] = useState(1);
  const nextThread = useRef(2);

  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const activeRequestRef = useRef<{ id: number; controller: AbortController } | null>(null);
  const requestIdRef = useRef(0);
  const lookingTimerRef = useRef<number | null>(null);
  const lookingLineRef = useRef("Looking…");
  const messageIdRef = useRef(0);
  const writingCountRef = useRef(0);
  const focusedLauncherRef = useRef(false);
  const cardReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const contextRef = useRef<ChatThreadContext>(emptyThreadContext());
  const listSeqRef = useRef(0);
  const listsRef = useRef(emptyLists);
  const listsReadRef = useRef<Promise<void>>(Promise.resolve());
  const listControllersRef = useRef(new Set<AbortController>());
  const mountedRef = useRef(true);
  const chatEpochRef = useRef(0);
  const reviewStatusRef = useRef(new Map<string, ReviewState>());
  const pendingReviewKeysRef = useRef(new Set<string>());
  const undoStatusRef = useRef(new Map<string, UndoState>());

  const place = placeFromRoute(route, deckSaveState);
  const busy = loading || writingCount > 0;
  const activeTitle = threadTitle(messages, input);
  const deckOpen = place?.kind === "deck" || place?.kind === "precon";
  const placeholder = deckOpen
    ? "Ask about this deck, or say what to change"
    : "Ask about your cards, or say what to change";
  const titleName = placeName(place, lists);
  const placeKey = !place
    ? ""
    : place.kind === "deck"
      ? `deck:${place.deckId}`
      : place.kind === "precon"
        ? `precon:${place.preconId}`
        : place.kind === "wishlist"
          ? `wishlist:${place.wishlistId}`
          : `binder:${place.collectionId ?? ""}`;

  const refreshLists = useCallback(() => {
    const seq = ++listSeqRef.current;
    const controller = new AbortController();
    listControllersRef.current.add(controller);
    const finish = () => listControllersRef.current.delete(controller);
    listsReadRef.current = Promise.all([
      readList(
        "/api/decks",
        controller.signal,
        (body) => parseWire(deckListResponseSchema, body).decks.map((deck) => ({ id: deck.deckId, name: deck.title })),
        [],
      ),
      readList(
        "/api/wishlists",
        controller.signal,
        (body) =>
          parseWire(wishlistListResponseSchema, body).wishlists.map((wishlist) => ({
            id: wishlist.wishlistId,
            name: wishlist.name,
          })),
        [],
      ),
      readList(
        "/api/collection/named/collections",
        controller.signal,
        (body) => {
          const overview = parseWire(namedCollectionOverviewSchema, body);
          return overview.state === "available"
            ? overview.collections.map((collection) => ({
                id: collection.collectionId,
                name: collection.displayName,
              }))
            : [];
        },
        [],
      ),
    ])
      .then(([decks, wishlists, binders]) => {
        finish();
        if (controller.signal.aborted || seq !== listSeqRef.current) return;
        listsRef.current = { decks, wishlists, binders };
        setLists(listsRef.current);
      })
      .catch(() => {
        finish();
        if (controller.signal.aborted || seq !== listSeqRef.current) return;
        listsRef.current = emptyLists;
        setLists(emptyLists);
      });
  }, []);

  /** Reads the sentence once a running reread of the list names is in, so a list made a moment ago is known. */
  const readSentence = async (text: string): Promise<ChatIntent> => {
    let read: Promise<void>;
    do {
      read = listsReadRef.current;
      await read;
    } while (read !== listsReadRef.current);
    return readChatText(text, knownFromLists(listsRef.current));
  };

  useEffect(() => {
    const check = () => setPlaytestOpen(Boolean(document.querySelector("dialog.playtest, #build-playtest")));
    check();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(check);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!inputFocusEndTick) return;
    const field = inputRef.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    const end = field.value.length;
    field.setSelectionRange(end, end);
  }, [inputFocusEndTick]);

  useEffect(() => {
    if (open || !focusedLauncherRef.current) return;
    focusedLauncherRef.current = false;
    launcherRef.current?.focus({ preventScroll: true });
  }, [open, firstRun, playtestOpen]);

  useEffect(() => {
    if (!open) return;
    refreshLists();
    const reread = () => refreshLists();
    window.addEventListener(collectionPublicationChangedEvent, reread);
    return () => {
      window.removeEventListener(collectionPublicationChangedEvent, reread);
    };
  }, [open, placeKey, refreshLists]);

  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [messages, looking, open]);

  useEffect(() => {
    if (viewCard !== null || !cardReturnFocusRef.current) return;
    const target = cardReturnFocusRef.current;
    cardReturnFocusRef.current = null;
    if (target.isConnected) target.focus({ preventScroll: true });
  }, [viewCard]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      activeRequestRef.current?.controller.abort();
      activeRequestRef.current = null;
      listSeqRef.current += 1;
      for (const controller of listControllersRef.current) controller.abort();
      listControllersRef.current.clear();
      if (lookingTimerRef.current !== null) {
        window.clearTimeout(lookingTimerRef.current);
        lookingTimerRef.current = null;
      }
    };
  }, []);

  const stopLookingTimer = () => {
    if (lookingTimerRef.current !== null) {
      window.clearTimeout(lookingTimerRef.current);
      lookingTimerRef.current = null;
    }
  };

  const abortActive = () => {
    requestIdRef.current += 1;
    activeRequestRef.current?.controller.abort();
    activeRequestRef.current = null;
    stopLookingTimer();
    setLoading(false);
    setLooking(null);
  };

  const isBusy = () => activeRequestRef.current !== null || writingCountRef.current > 0;

  const beginWrite = () => {
    writingCountRef.current += 1;
    setWritingCount(writingCountRef.current);
  };

  const endWrite = () => {
    writingCountRef.current = Math.max(0, writingCountRef.current - 1);
    if (mountedRef.current) setWritingCount(writingCountRef.current);
  };

  const openCardView = (card: ChatCard, opener?: HTMLButtonElement) => {
    cardReturnFocusRef.current = opener ?? null;
    setViewCard({
      oracleId: card.oracleId,
      ...(card.printingId ? { printingId: card.printingId } : {}),
      ...(card.finish ? { finish: card.finish } : {}),
    });
  };

  const registerBlocks = (messageId: number, blocks: ChatBlock[]) => {
    blocks.forEach((block, index) => {
      const key = `${messageId}:${index}`;
      if (block.kind === "review") {
        reviewStatusRef.current.set(key, "pending");
        pendingReviewKeysRef.current.add(key);
      } else if (block.kind === "undo") {
        undoStatusRef.current.set(key, "pending");
      }
    });
  };

  const appendAnswer = (answer: ChatAnswer, intent?: ChatIntent | null) => {
    const cards = cardsFromAnswer(answer);
    const read = intent?.kind === "owned" || intent?.kind === "cardPrice" || intent?.kind === "open";
    const followUp = read && (intent.card.by === "result" || intent.card.by === "last");
    contextRef.current = {
      cards,
      // Keep numbered results while "it" refers to the individual card we just answered about.
      results: followUp ? (contextRef.current.results ?? contextRef.current.cards) : undefined,
      lastQuestion: intent?.kind === "owned" || intent?.kind === "cardPrice" ? intent.kind : undefined,
      compared: answer.compared ?? null,
      buildQuestions: answer.buildQuestions,
      nameQuestion: answer.nameQuestion,
      placeKey,
    };
    messageIdRef.current += 1;
    const id = messageIdRef.current;
    registerBlocks(id, answer.blocks);
    const message: AnswerMessage = { id, role: "assistant", blocks: answer.blocks };
    setMessages((current) => [...current, message]);
  };

  const cancelWaitingReviews = () => {
    const keys = [...pendingReviewKeysRef.current];
    if (keys.length === 0) return;
    pendingReviewKeysRef.current.clear();
    for (const key of keys) reviewStatusRef.current.set(key, "cancelled");
    setReviewStates((current) => {
      const next = { ...current };
      for (const key of keys) next[key] = "cancelled";
      return next;
    });
  };

  const showThread = (thread?: StoredThread) => {
    chatEpochRef.current += 1;
    setMenuRect(null);
    setMessages(thread?.messages ?? []);
    setInput(thread?.draft ?? "");
    contextRef.current = thread?.context ?? emptyThreadContext();
    reviewStatusRef.current = new Map(Object.entries(thread?.reviewStates ?? {}));
    pendingReviewKeysRef.current.clear();
    undoStatusRef.current = new Map(Object.entries(thread?.undoStates ?? {}));
    setReviewStates(thread?.reviewStates ?? {});
    setUndoStates(thread?.undoStates ?? {});
    setInputFocusEndTick((tick) => tick + 1);
  };

  const clearChat = () => {
    abortActive();
    showThread();
  };

  const switchThread = (target?: StoredThread) => {
    if (isBusy()) return;
    const saved = threads.filter((thread) => thread !== target);
    if (!threadIsBlank(messages, input)) {
      // A confirmation belongs to the original view. Never revive one after a switch.
      const reviews = { ...reviewStates };
      for (const key of pendingReviewKeysRef.current) reviews[key] = "cancelled";
      saved.push({
        number: threadNumber,
        messages,
        draft: input,
        context: contextRef.current,
        reviewStates: reviews,
        undoStates,
      });
    }
    if (target || !threadIsBlank(messages, input)) setThreadNumber(target?.number ?? nextThread.current++);
    setThreads(saved);
    showThread(target);
  };

  const confirmReview = async (block: Extract<ChatBlock, { kind: "review" }>, blockKey: string) => {
    if ((reviewStatusRef.current.get(blockKey) ?? "pending") !== "pending") return;
    reviewStatusRef.current.set(blockKey, "running");
    pendingReviewKeysRef.current.delete(blockKey);
    setReviewStates((current) => ({ ...current, [blockKey]: "running" }));
    const epoch = chatEpochRef.current;
    beginWrite();
    let answer: ChatAnswer;
    try {
      answer = await block.run();
    } catch {
      if (mountedRef.current) refreshLists();
      if (!mountedRef.current || chatEpochRef.current !== epoch) return;
      reviewStatusRef.current.set(blockKey, "failed");
      setReviewStates((current) => ({ ...current, [blockKey]: "failed" }));
      return;
    } finally {
      endWrite();
    }
    if (mountedRef.current) refreshLists();
    if (!mountedRef.current || chatEpochRef.current !== epoch) return;
    reviewStatusRef.current.set(blockKey, "confirmed");
    setReviewStates((current) => ({ ...current, [blockKey]: "confirmed" }));
    appendAnswer(answer);
  };

  const cancelReview = (block: Extract<ChatBlock, { kind: "review" }>, blockKey: string) => {
    if ((reviewStatusRef.current.get(blockKey) ?? "pending") !== "pending") return;
    reviewStatusRef.current.set(blockKey, "cancelled");
    pendingReviewKeysRef.current.delete(blockKey);
    setReviewStates((current) => ({ ...current, [blockKey]: "cancelled" }));
    if (block.cancel) {
      setInput(block.cancel.text);
      setInputFocusEndTick((tick) => tick + 1);
    }
  };

  const runUndo = async (block: Extract<ChatBlock, { kind: "undo" }>, blockKey: string) => {
    if ((undoStatusRef.current.get(blockKey) ?? "pending") !== "pending") return;
    undoStatusRef.current.set(blockKey, "running");
    setUndoStates((current) => ({ ...current, [blockKey]: "running" }));
    const epoch = chatEpochRef.current;
    beginWrite();
    let answer: ChatAnswer;
    try {
      answer = await block.run();
    } catch {
      if (mountedRef.current) refreshLists();
      if (!mountedRef.current || chatEpochRef.current !== epoch) return;
      undoStatusRef.current.set(blockKey, "failed");
      setUndoStates((current) => ({ ...current, [blockKey]: "failed" }));
      return;
    } finally {
      endWrite();
    }
    if (mountedRef.current) refreshLists();
    if (!mountedRef.current || chatEpochRef.current !== epoch) return;
    undoStatusRef.current.set(blockKey, "done");
    setUndoStates((current) => ({ ...current, [blockKey]: "done" }));
    appendAnswer(answer);
  };

  const runIntent = (given: ChatIntent | null, userText: string, showUser = true) => {
    if (activeRequestRef.current) return;
    cancelWaitingReviews();
    const id = ++requestIdRef.current;
    const controller = new AbortController();
    activeRequestRef.current = { id, controller };
    messageIdRef.current += 1;
    if (showUser) {
      const message: UserMessage = { id: messageIdRef.current, role: "user", text: userText };
      setMessages((current) => [...current, message]);
    }
    setLoading(true);
    setLooking(null);
    lookingLineRef.current = "Looking…";
    stopLookingTimer();
    lookingTimerRef.current = window.setTimeout(() => {
      lookingTimerRef.current = null;
      if (activeRequestRef.current?.id === id) setLooking(lookingLineRef.current);
    }, 300);
    const deckEditor = deckEditorActionsRef?.current
      ? { deckId: deckEditorActionsRef.current.editFrom.deckId, actions: deckEditorActionsRef.current }
      : null;
    const context: ChatContext = {
      place,
      cards: contextRef.current.cards,
      compared: contextRef.current.compared,
      signal: controller.signal,
      writeToken,
      deckEditor,
    };
    const previous = contextRef.current;
    const answerIntent = (request: ChatIntent) => {
      if (
        (request.kind === "open" || request.kind === "owned" || request.kind === "cardPrice") &&
        request.card.by === "result" &&
        previous.results
      ) {
        return answerChat(request, { ...context, cards: previous.results });
      }
      return answerChat(request, context);
    };
    let intent = given;
    const questions = contextRef.current.placeKey === placeKey ? contextRef.current.buildQuestions : undefined;
    const nameQuestion = contextRef.current.nameQuestion;
    const askLocalAi = async (ruled: ChatIntent, firstAnswer: ChatAnswer | null): Promise<ChatAnswer> => {
      if (
        (ruled.kind === "unclear" && ruled.reason === "what") ||
        (firstAnswer && ruled.kind === "find" && !ruled.owned)
      ) {
        const wish = await answerWish(userText, context);
        if (wish) {
          intent = wish.intent;
          return wish.answer;
        }
      }
      const keep = async (): Promise<ChatAnswer> => firstAnswer ?? (await answerIntent(ruled));
      const status = await readApiJson<unknown>("/api/chat/local-ai", { signal: controller.signal })
        .then((body) => parseWire(localAiStatusSchema, body))
        .catch((error: unknown) => {
          if (controller.signal.aborted || (error as Error).name === "AbortError") throw error;
          return null;
        });
      if (!(status?.enabled && status.problem === null)) return keep();
      const line =
        status.state === "ready"
          ? "Reading that with the local AI…"
          : "Starting the local AI. This takes about half a minute the first time.";
      lookingLineRef.current = line;
      setLooking((current) => (current === null ? current : line));
      const lists = listsRef.current;
      let action: ReturnType<typeof localAiActionSchema.parse>;
      try {
        const body = await writeApiJson<unknown>("/api/chat/local-ai/read", {
          method: "POST",
          writeToken: context.writeToken,
          signal: controller.signal,
          body: { text: userText, open: localAiOpen(place, lists), ...localAiNames(lists) },
        });
        action = parseWire(localAiActionSchema, (body as { action?: unknown } | null)?.action);
      } catch (error) {
        if (controller.signal.aborted || (error as Error).name === "AbortError") throw error;
        if (firstAnswer) return firstAnswer;
        const answer = await answerIntent(ruled);
        return {
          ...answer,
          blocks: [...answer.blocks, { kind: "text" as const, text: "The local AI didn't answer." }],
        };
      }
      const parsed = intentFromAction(action, userText, knownFromLists(lists), place?.kind === "wishlist");
      if (!parsed) return keep();
      // The local AI sometimes drops "do I own"; its list would then show cards the user doesn't have.
      const askedOwned = ruled.kind === "owned" || (ruled.kind === "find" && ruled.owned);
      if (
        firstAnswer &&
        askedOwned &&
        parsed.intent.kind !== "owned" &&
        !(parsed.intent.kind === "find" && parsed.intent.owned)
      )
        return firstAnswer;
      if (parsed.ask) {
        return {
          blocks: [
            { kind: "text" as const, text: "Did you mean this?" },
            { kind: "choices" as const, choices: [{ label: parsed.label, intent: parsed.intent }] },
          ],
        };
      }
      if (
        firstAnswer &&
        (parsed.intent.kind === "refuse" || parsed.intent.kind === "help" || parsed.intent.kind === "unclear")
      )
        return firstAnswer;
      intent = parsed.intent;
      const answer = await answerIntent(parsed.intent);
      if (firstAnswer && answer.foundNothing) {
        intent = ruled;
        return firstAnswer;
      }
      if (parsed.intent.kind === "refuse" || parsed.intent.kind === "help") return answer;
      return {
        ...answer,
        blocks: [{ kind: "text" as const, text: `I read that as “${parsed.label}”.` }, ...answer.blocks],
      };
    };
    void (async () => {
      let ruled = intent ?? (await readSentence(userText));
      intent = ruled;
      controller.signal.throwIfAborted();
      if (given === null) {
        const named = nameReply(userText, nameQuestion, ruled);
        if (named) {
          if ("blocks" in named) return named;
          intent = named;
          return answerChat(named, context);
        }
        const reply = buildReply(userText, questions, ruled);
        if (reply) {
          if ("blocks" in reply) return reply;
          intent = reply;
          return answerChat(reply, context);
        }
      }
      if (!given && previous.lastQuestion && (previous.results?.length || previous.cards.length)) {
        const ref =
          ruled.kind === "open" && /^what about /i.test(userText)
            ? ruled.card
            : ruled.kind === "unclear" && ruled.reason === "what"
              ? cardReference(ruled.text.replace(/^and /i, ""))?.ref
              : null;
        if (ref) {
          ruled = { kind: previous.lastQuestion, card: ref };
          intent = ruled;
        }
      }
      if (ruled.kind === "unclear") {
        if ((ruled.reason === "what" || ruled.reason === "which-card") && userText.length <= 300)
          return askLocalAi(ruled, null);
        return answerIntent(ruled);
      }
      if (given === null && userText.length <= 300) {
        const answer = await answerIntent(ruled);
        if (answer.foundNothing) return askLocalAi(ruled, answer);
        return answer;
      }
      return answerIntent(ruled);
    })()
      .then((answer) => {
        if (controller.signal.aborted || activeRequestRef.current?.id !== id) return;
        activeRequestRef.current = null;
        stopLookingTimer();
        setLoading(false);
        setLooking(null);
        appendAnswer(answer, intent);
        if (intent?.kind === "open") {
          const [card, ...others] = cardsFromAnswer(answer);
          if (card && others.length === 0) openCardView(card);
        }
      })
      .catch((error) => {
        if (controller.signal.aborted || activeRequestRef.current?.id !== id) return;
        activeRequestRef.current = null;
        stopLookingTimer();
        setLoading(false);
        setLooking(null);
        if ((error as Error).name === "AbortError") return;
        messageIdRef.current += 1;
        const message: ErrorMessage = {
          id: messageIdRef.current,
          role: "error",
          text: "I couldn't read that. Try again.",
          retryIntent: intent,
          retryText: userText,
        };
        setMessages((current) => [...current, message]);
      });
  };

  const sendText = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || activeRequestRef.current) return;
    setInput("");
    runIntent(null, trimmed, true);
  };

  const closePanel = () => {
    focusedLauncherRef.current = true;
    setMenuRect(null);
    setOpen(false);
  };

  const renderBlock = (block: ChatBlock, blockKey: string): ReactNode => {
    if (block.kind === "text") return <p key={blockKey}>{block.text}</p>;
    if (block.kind === "cards") {
      return (
        <div className="chat-box" key={blockKey}>
          {block.cards.map((card, index) => (
            <div className="chat-row" key={`${card.oracleId}-${index}`}>
              <ChatCardThumb printingId={card.printingId} />
              <div className="chat-card-copy">
                <button
                  type="button"
                  className="chat-card-name"
                  onClick={(event) => openCardView(card, event.currentTarget)}
                >
                  {card.quantity && card.quantity > 1 ? `${card.quantity} × ${card.name}` : card.name}
                </button>
                <div className="chat-card-detail">{card.detail}</div>
              </div>
              {card.price && <span className="chat-card-price">{card.price}</span>}
            </div>
          ))}
          {(block.more === null || block.more > 0) && (
            <p className="chat-card-more">
              {block.more === null ? "There are more matches." : `And ${block.more.toLocaleString("en-US")} more.`}
              {block.search && " Type more of the name to narrow it."}
            </p>
          )}
        </div>
      );
    }
    if (block.kind === "table") return <ChatTable block={block} onOpenCard={openCardView} key={blockKey} />;
    if (block.kind === "choices") {
      return (
        <div className="chat-chips" key={blockKey}>
          {block.choices.map((choice, index) => (
            <button
              key={`${choice.label}-${index}`}
              type="button"
              className="chat-chip"
              disabled={loading}
              onClick={() => runIntent(choice.intent, choice.label, true)}
            >
              {choice.label}
            </button>
          ))}
        </div>
      );
    }
    if (block.kind === "review") {
      const status = reviewStates[blockKey] ?? "pending";
      const settled = status === "confirmed" || status === "cancelled" || status === "failed";
      const showNotes = block.notes.length > 0 || status === "cancelled" || status === "failed";
      return (
        <div className="chat-box chat-review" key={blockKey}>
          <div className="chat-table-caption">{block.title}</div>
          {block.facts && block.facts.length > 0 && <ChatTableRows rows={block.facts} onOpenCard={openCardView} />}
          {block.rows.map((row, index) => {
            const card = row.card;
            const delta = row.delta.trim();
            const deltaClass = delta.startsWith("+")
              ? " chat-review-delta--add"
              : /^[-−]/u.test(delta)
                ? " chat-review-delta--remove"
                : "";
            return (
              <div className="chat-row chat-review-row" key={`${row.delta}-${row.label}-${index}`}>
                <span className={`chat-review-delta${deltaClass}`}>{row.delta}</span>
                <div className="chat-card-copy">
                  {card ? (
                    <button
                      type="button"
                      className="chat-card-name"
                      onClick={(event) => openCardView(card, event.currentTarget)}
                    >
                      {row.label}
                    </button>
                  ) : (
                    <span className="chat-review-label">{row.label}</span>
                  )}
                </div>
                {card?.price && <span className="chat-review-price">{card.price}</span>}
              </div>
            );
          })}
          {showNotes && (
            <div className="chat-review-notes">
              {block.notes.map((note, index) => (
                <p key={index}>{note}</p>
              ))}
              {status === "cancelled" && <p>{block.cancel ? "Not built." : "Not changed."}</p>}
              {status === "failed" && <p>Something went wrong. Check before you try again.</p>}
            </div>
          )}
          {!settled && (
            <div className="chat-review-actions">
              <button
                type="button"
                className="primary-button"
                disabled={status !== "pending"}
                onClick={() => void confirmReview(block, blockKey)}
              >
                {block.confirm}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={status !== "pending"}
                onClick={() => cancelReview(block, blockKey)}
              >
                {block.cancel?.label ?? "Cancel"}
              </button>
            </div>
          )}
        </div>
      );
    }
    if (block.kind === "undo") {
      const status = undoStates[blockKey] ?? "pending";
      if (status === "running" || status === "done") return null;
      if (status === "failed") {
        return (
          <p className="chat-review-note" key={blockKey}>
            Something went wrong. Check before you try again.
          </p>
        );
      }
      return (
        <div className="chat-chips" key={blockKey}>
          <button type="button" className="chat-chip" onClick={() => void runUndo(block, blockKey)}>
            Undo
          </button>
        </div>
      );
    }
    return (
      <a key={blockKey} className="chat-link" href={block.hash}>
        {block.label}
      </a>
    );
  };

  const welcomeText = "Ask me about your cards, decks, binders and wishlists.";
  const welcomeChips = deckOpen
    ? ["What does it still need?", "Best cheap upgrades", "What does this deck cost?", "How many lands are in here?"]
    : ["Find Sol Ring", "How much is Sol Ring?", "What can you do?"];

  return (
    <>
      {open && (
        <section
          className="chat-panel"
          role="dialog"
          aria-label="Chat"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            closePanel();
          }}
        >
          <header className="chat-panel-header">
            <h2 className="chat-panel-title">Chat</h2>
            <span className="chat-panel-place">{titleName}</span>
            <button
              type="button"
              className="secondary-button chat-panel-new"
              disabled={busy}
              onClick={() => switchThread()}
            >
              New chat
            </button>
            <button
              ref={menuButtonRef}
              type="button"
              className="chat-panel-icon"
              aria-label="Chat options"
              title="Chat options"
              aria-haspopup="menu"
              aria-expanded={menuRect !== null}
              onClick={(event) => {
                if (menuRect) {
                  setMenuRect(null);
                  return;
                }
                const rect = event.currentTarget.getBoundingClientRect();
                setMenuRect({ top: rect.top, right: rect.right, bottom: rect.bottom });
              }}
            >
              <Icon name="dots" className="ui-icon--button" />
            </button>
            <button
              type="button"
              className="chat-panel-icon"
              aria-label="Close chat"
              title="Close chat"
              onClick={closePanel}
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
          </header>
          <div ref={logRef} className="chat-log" role="log" aria-live="polite">
            {messages.length === 0 && (
              <div className="chat-welcome">
                <p>{welcomeText}</p>
                <div className="chat-chips">
                  {welcomeChips.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      className="chat-chip"
                      disabled={loading}
                      onClick={() => sendText(chip)}
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((message) => {
              if (message.role === "user") {
                return (
                  <div key={message.id} className="chat-me">
                    {message.text}
                  </div>
                );
              }
              if (message.role === "error") {
                return (
                  <div key={message.id} className="chat-a">
                    <p>{message.text}</p>
                    <div className="chat-chips">
                      <button
                        type="button"
                        className="chat-chip"
                        disabled={loading}
                        onClick={() => runIntent(message.retryIntent, message.retryText, false)}
                      >
                        Try again
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <div key={message.id} className="chat-a">
                  {message.blocks.map((block, index) => renderBlock(block, `${message.id}:${index}`))}
                </div>
              );
            })}
            {looking && (
              <div className="chat-looking" role="status">
                {looking}
              </div>
            )}
          </div>
          <form
            className="chat-panel-compose"
            onSubmit={(event) => {
              event.preventDefault();
              sendText(input);
            }}
          >
            <input
              ref={inputRef}
              className="chat-panel-input"
              type="text"
              value={input}
              aria-label={placeholder}
              placeholder={placeholder}
              autoComplete="off"
              onChange={(event) => setInput(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  sendText(input);
                }
              }}
            />
            <button type="submit" className="chat-panel-send" disabled={loading || input.trim() === ""}>
              Send
            </button>
          </form>
        </section>
      )}
      {menuRect && (
        <ContextMenu
          label="Chat options"
          x={0}
          y={0}
          anchor={menuRect}
          opener={menuButtonRef.current}
          actions={[
            { label: "Clear chat", onSelect: clearChat },
            ...threads.map((thread) => ({
              label: `Chat ${thread.number} · ${threadTitle(thread.messages, thread.draft)}`,
              disabled: busy,
              onSelect: () => switchThread(thread),
            })),
            {
              label: `Current · ${activeTitle || "New chat"}`,
              disabled: true,
              onSelect: () => {},
            },
          ]}
          onClose={(restoreFocus) => {
            setMenuRect(null);
            if (restoreFocus) menuButtonRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {viewCard && (
        <CardView
          key={viewCard.oracleId}
          oracleId={viewCard.oracleId}
          printingId={viewCard.printingId}
          onShowPrinting={(oracleId, printingId) => {
            setViewCard((current) =>
              current ? { ...current, oracleId: oracleId || current.oracleId, printingId } : current,
            );
          }}
          onClose={() => setViewCard(null)}
          actions={({ refusal, ...card }) => (
            <AddToDeckAction key={card.oracleId} card={card} writeToken={writeToken} refusal={refusal} />
          )}
        />
      )}
      {!open && !firstRun && !playtestOpen && (
        <button
          ref={launcherRef}
          type="button"
          className="chat-launcher"
          aria-label="Open chat"
          title="Open chat"
          onClick={() => {
            setMenuRect(null);
            setOpen(true);
          }}
        >
          <Icon name="chat" className="ui-icon--button chat-launcher-icon" />
        </button>
      )}
    </>
  );
}
