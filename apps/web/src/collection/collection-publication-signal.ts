/**
 * A registration write moves copies between binders and a deck's own collection.
 * The retained Collections overview caches its binder summaries by design, so it
 * must be told to re-read them; the shell owns that invalidation signal.
 */
export const collectionPublicationChangedEvent = "mtg:collection-publication-changed";

export function notifyCollectionPublicationChanged(): void {
  window.dispatchEvent(new Event(collectionPublicationChangedEvent));
}
