import { useEffect, useRef } from "react";

/** Where a screen with a card list and a set list stands. */
type SetPlace<T> = { mode: "card" | "set"; set: T | null };
type SetHistoryState<T> = { setPlace?: SetPlace<T> & { owner: string }; setStep?: boolean };

function historyState<T>(): SetHistoryState<T> {
  return (window.history.state ?? {}) as SetHistoryState<T>;
}

/**
 * Gives an opened set its own step in the browser history, so Back returns to the set list (#2426).
 * The address stays the same, so the shell's hash routing never sees these steps.
 */
export function useSetHistory<T extends { setCode: string }>(
  owner: string,
  active: boolean,
  place: SetPlace<T>,
  restore: (place: SetPlace<T>) => void,
) {
  const latest = useRef({ active, place, restore });
  latest.current = { active, place, restore };
  const record = () =>
    window.history.replaceState(
      { ...window.history.state, setPlace: { owner, mode: latest.current.place.mode, set: latest.current.place.set } },
      "",
    );

  useEffect(() => {
    if (active) record();
  }, [active, owner, place.mode, place.set]);

  useEffect(() => {
    const onPopState = () => {
      const incoming = historyState<T>().setPlace;
      const { active: shown, place: current, restore: apply } = latest.current;
      if (!shown || !incoming || incoming.owner !== owner) return;
      if (incoming.mode === current.mode && incoming.set?.setCode === current.set?.setCode) return;
      apply({ mode: incoming.mode, set: incoming.set });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [owner]);

  return {
    /** Call before showing a set. */
    openSetStep: () => {
      // A set closed in place leaves its step behind; the next set takes it over.
      if (historyState().setStep) return;
      record();
      window.history.pushState({ ...window.history.state, setStep: true }, "");
    },
    /** Goes back to the list the set was opened from; false when the set has no step of its own. */
    leaveSetStep: (): boolean => {
      if (!historyState().setStep) return false;
      window.history.back();
      return true;
    },
  };
}
