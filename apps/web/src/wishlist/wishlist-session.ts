import {
  type WishlistItem,
  type WishlistResponse,
  type WishlistSummary,
  wishlistResponseSchema,
} from "@mtg-tool/shared";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";

export const wishlistUrl = (wishlistId: string) => `/api/wishlists/${encodeURIComponent(wishlistId)}`;

const changedElsewhere =
  "This wishlist was changed in another window, so your change was not saved. The latest list is shown; try again.";

/** Note text the store does not hold yet. A failed one keeps its text until it is saved or dropped. */
export type NoteDraft = { text: string; name: string; state: "typing" | "saving" | "failed"; message: string };

export type WishlistSessionState = {
  list: WishlistResponse | null;
  /** Why the last read failed; the list, when there is one, is from before that. */
  readError: string;
  missing: boolean;
  drafts: Readonly<Record<string, NoteDraft>>;
};

type Change = { method: "POST" | "PATCH" | "DELETE"; path?: string; body?: object };

/**
 * One wishlist's edits. Every change saves at once, one at a time and in order, each on the list the one before it
 * saved. It outlives the open page, so a note that failed to save is still there when the user comes back.
 */
export class WishlistSession {
  state: WishlistSessionState = { list: null, readError: "", missing: false, drafts: {} };
  private readonly listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private saves = 0;
  private reads = 0;
  private shownRead = 0;

  constructor(
    readonly wishlistId: string,
    private readonly shell: { writeToken: () => string; onSaved: () => void },
  ) {}

  get writeToken() {
    return this.shell.writeToken();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<WishlistSessionState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  /** A read that a save overtook is not shown: it may hold the list from before that save. */
  private async read(): Promise<WishlistResponse> {
    const { saves } = this;
    const turn = ++this.reads;
    const current = () => saves === this.saves && turn > this.shownRead;
    try {
      const list = parseWire(wishlistResponseSchema, await readApiJson(wishlistUrl(this.wishlistId)));
      if (current()) {
        this.shownRead = turn;
        this.set({ list, readError: "", missing: false });
      }
      return list;
    } catch (error) {
      if (current())
        this.set(
          error instanceof ApiError && error.status === 404
            ? { list: null, readError: "", missing: true }
            : { readError: (error as Error).message },
        );
      throw error;
    }
  }
  load = () =>
    this.read().then(
      () => undefined,
      () => undefined,
    );

  /** Resolves with "" once saved, or with why it was not. */
  private send(change: (list: WishlistResponse) => Change | null): Promise<string> {
    const save = async (list: WishlistResponse) => {
      const request = change(list);
      if (!request) return;
      const body = await writeApiJson<unknown>(`${wishlistUrl(this.wishlistId)}${request.path ?? ""}`, {
        method: request.method,
        writeToken: this.shell.writeToken(),
        body: { ...request.body, expectedRevision: list.revision, expectedCatalogReview: list.catalogReview },
      });
      this.saves += 1;
      this.set(
        // Only deleting the wishlist itself answers with nothing.
        body === undefined
          ? { list: null, missing: true, drafts: {} }
          : { list: parseWire(wishlistResponseSchema, body), readError: "" },
      );
      this.shell.onSaved();
    };
    const run = async () => {
      try {
        const sent = this.state.list ?? (await this.read());
        try {
          await save(sent);
        } catch (error) {
          if (!(error instanceof ApiError) || (error.status !== 409 && error.status !== 404)) throw error;
          const head = await this.read().catch(() => {
            throw error;
          });
          if (head.revision !== sent.revision) throw new Error(changedElsewhere);
          if (error.status === 404) throw error;
          // Only something outside this wishlist moved, such as a deck save: send it once more on the same list.
          await save(head);
        }
        return "";
      } catch (error) {
        return (error as Error).message || "The change could not be saved.";
      } finally {
        this.waiting -= 1;
      }
    };
    this.waiting += 1;
    const result = this.queue.then(run);
    this.queue = result;
    return result;
  }

  editDetails(details: Pick<WishlistSummary, "name" | "accentColor" | "coverImage">) {
    return this.send(() => ({ method: "PATCH", body: details }));
  }
  deleteList() {
    return this.send(() => ({ method: "DELETE" }));
  }
  addCard(card: Pick<WishlistItem, "oracleId"> & Partial<Pick<WishlistItem, "printingId" | "finish">>) {
    return this.send(() => ({ method: "POST", path: "/items", body: { ...card, quantity: 1 } }));
  }
  editItem(itemId: string, edit: Partial<Pick<WishlistItem, "quantity" | "printingId" | "finish" | "note">>) {
    return this.send(() => ({ method: "PATCH", path: `/items/${itemId}`, body: edit }));
  }
  /** Counts from the saved quantity when its turn comes, so quick clicks add up. It never removes the card. */
  changeQuantity(itemId: string, delta: number) {
    return this.send((list) => {
      const quantity = (list.items.find((item) => item.itemId === itemId)?.quantity ?? 0) + delta;
      return quantity < 1 ? null : { method: "PATCH", path: `/items/${itemId}`, body: { quantity } };
    });
  }
  async removeItem(itemId: string) {
    const problem = await this.send(() => ({ method: "DELETE", path: `/items/${itemId}` }));
    if (!problem) this.dropNote(itemId);
    return problem;
  }
  async gotItem(
    itemId: string,
    body: {
      quantity: number;
      printingId: string;
      finish: NonNullable<WishlistItem["finish"]>;
      binder: { collectionId: string; expectedActiveSnapshotId: string };
    },
  ) {
    const problem = await this.send(() => ({ method: "POST", path: `/items/${itemId}/got`, body }));
    if (!problem && !this.state.list?.items.some((item) => item.itemId === itemId)) this.dropNote(itemId);
    return problem;
  }

  private setDraft(itemId: string, draft: NoteDraft | undefined) {
    const { [itemId]: _replaced, ...drafts } = this.state.drafts;
    this.set({ drafts: draft ? { ...drafts, [itemId]: draft } : drafts });
  }
  typeNote(item: Pick<WishlistItem, "itemId" | "name">, text: string) {
    this.setDraft(item.itemId, { text, name: item.name, state: "typing", message: "" });
  }
  dropNote(itemId: string) {
    this.setDraft(itemId, undefined);
  }
  async saveNote(itemId: string) {
    const draft = this.state.drafts[itemId];
    if (!draft || draft.state === "saving") return;
    if (draft.state === "typing" && draft.text === this.state.list?.items.find((item) => item.itemId === itemId)?.note)
      return this.dropNote(itemId);
    const sending: NoteDraft = { ...draft, state: "saving", message: "" };
    this.setDraft(itemId, sending);
    const message = await this.editItem(itemId, { note: draft.text });
    // Text typed while this was on its way is a newer draft with its own save.
    if (this.state.drafts[itemId] !== sending) return;
    this.setDraft(itemId, message ? { ...sending, state: "failed", message } : undefined);
  }

  get unsaved() {
    return this.waiting > 0 || Object.keys(this.state.drafts).length > 0;
  }
  /** Saves the notes still open and waits for every change; true when nothing is left unsaved. */
  async flush(): Promise<boolean> {
    await Promise.all(Object.keys(this.state.drafts).map((itemId) => this.saveNote(itemId)));
    await this.queue;
    return !this.unsaved;
  }
}
