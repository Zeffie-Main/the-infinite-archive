import { useEffect, useRef, useState } from "react";
import {
  type BuildTutorialVisit,
  readBuildTutorialVisit,
  writeBuildTutorialPreference,
} from "../../build-tutorial-preference.js";
import { Icon } from "../../shared/icons.js";
import { SheetActions, SheetDialog } from "../../shared/sheet.js";
import "./build-tutorial.css";

export type BuildTutorialProgress = {
  commanderFormat: boolean;
  hasCommander: boolean;
  hasMainboardCard: boolean;
  saved: boolean;
  deckSize: number;
};

type TutorialStep = {
  id: "intro" | "commander" | "search" | "save" | "fill" | "check" | "play";
  title: string;
  text: string;
  tick?: string;
  done?: (progress: BuildTutorialProgress) => boolean;
};

const STEPS: readonly TutorialStep[] = [
  {
    id: "intro",
    title: "A Commander deck in short",
    text: "A Commander deck has 100 cards: your commander and 99 others. Apart from basic lands, you use one copy of each card. This guide points at each control as you go, and you can leave it at any time.",
  },
  {
    id: "commander",
    title: "Pick your commander",
    text: "Press Commander and pick a legendary creature you like. The mana symbols on that card, in its cost and in its text, decide which colors your deck can use.",
    tick: "You have a commander.",
    done: ({ hasCommander }) => hasCommander,
  },
  {
    id: "search",
    title: "Add cards you like",
    text: "Type a card's name in the Add cards box and add it to the deck. The button with the three lines has more choices, such as a price limit.",
    tick: "You added a card.",
    done: ({ hasMainboardCard }) => hasMainboardCard,
  },
  {
    id: "save",
    title: "Save your deck",
    text: "Build mode keeps your changes as a draft. Press Save to keep them in the deck.",
    tick: "Everything is saved.",
    done: ({ saved, deckSize }) => saved && deckSize > 0,
  },
  {
    id: "fill",
    title: "Let the app fill the rest",
    text: "Press Fill deck, or Build deck if it is still empty. Choose how strong the deck should be, from bracket 1 (casual) to 5 (tournament level), and which cards it may use. Generate deck then fills your draft with suggested cards, and you decide what to keep. It only works on a saved deck.",
    tick: "Your deck has 100 cards.",
    done: ({ deckSize }) => deckSize === 100,
  },
  {
    id: "check",
    title: "Check the rules",
    text: "This line shows the number of cards, the price and the bracket, and whether the deck follows the Commander rules. Press Validate if it asks you to.",
  },
  {
    id: "play",
    title: "See how it plays",
    text: "Stats shows what your cards cost and which colors they need. Playtest deals you a hand so you can try the deck. When you like it, save it. You can open this guide again with the Tutorial button.",
  },
];

export function useBuildTutorial(progress: BuildTutorialProgress) {
  const [visit] = useState<BuildTutorialVisit>(() => (progress.commanderFormat ? readBuildTutorialVisit() : "none"));
  const [offerOpen, setOfferOpen] = useState(visit === "offer");
  const [reminderVisible, setReminderVisible] = useState(visit === "reminder");
  const [guideOpen, setGuideOpen] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const step = STEPS[stepIndex] ?? STEPS[0]!;

  // Showing the reminder consumes it for later visits; the line stays for this one.
  useEffect(() => {
    if (visit === "reminder") writeBuildTutorialPreference("done");
  }, [visit]);

  useEffect(() => {
    if (!guideOpen) return;
    const root = document.documentElement;
    root.dataset.tutorialStep = step.id;
    return () => {
      delete root.dataset.tutorialStep;
    };
  }, [guideOpen, step.id]);

  useEffect(() => {
    if (!guideOpen) return;
    headingRef.current?.focus({ preventScroll: true });
  }, [guideOpen, stepIndex]);

  // These steps point at controls that scroll out of view with the page; the Build bar stays pinned.
  useEffect(() => {
    if (!guideOpen || !["commander", "check", "play"].includes(step.id)) return;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [guideOpen, step.id]);

  const openGuide = () => {
    writeBuildTutorialPreference("done");
    setOfferOpen(false);
    setReminderVisible(false);
    setStepIndex(0);
    setGuideOpen(true);
  };

  const closeOffer = () => {
    writeBuildTutorialPreference("closed");
    setOfferOpen(false);
  };

  const endTutorial = () => {
    setGuideOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const toggleGuide = () => {
    if (guideOpen) endTutorial();
    else openGuide();
  };

  const next = () => {
    if (stepIndex >= STEPS.length - 1) endTutorial();
    else setStepIndex(stepIndex + 1);
  };

  const back = () => setStepIndex((index) => Math.max(0, index - 1));

  return {
    button: (
      <button
        ref={buttonRef}
        type="button"
        className="deck-keys-trigger build-tutorial-trigger"
        aria-label="Tutorial"
        title="Tutorial"
        aria-pressed={guideOpen}
        onClick={toggleGuide}
      >
        <Icon name="book" className="ui-icon--button" />
      </button>
    ),
    reminder: reminderVisible ? (
      <p className="deck-content-note build-tutorial-reminder" role="status">
        You can start the tutorial any time with the Tutorial button.{" "}
        <button type="button" className="text-button" onClick={() => setReminderVisible(false)}>
          Got it
        </button>
      </p>
    ) : null,
    overlay: (
      <>
        {offerOpen && (
          <SheetDialog title="New to deck building?" className="build-tutorial-offer" onClose={closeOffer}>
            <p className="sheet-body">
              A short guide shows you how to build a Commander deck, one step at a time, right here in Build mode.
            </p>
            <SheetActions>
              <button type="button" className="secondary-button" onClick={closeOffer}>
                Close
              </button>
              <button type="button" className="sheet-primary" onClick={openGuide}>
                Start tutorial
              </button>
            </SheetActions>
          </SheetDialog>
        )}
        {guideOpen && (
          <section
            className="build-tutorial-panel"
            role="region"
            aria-label="Tutorial"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              endTutorial();
            }}
          >
            <div className="build-tutorial-head">
              <div className="build-tutorial-dots" aria-hidden="true">
                {STEPS.map((item, index) => (
                  <span key={item.id} className={`build-tutorial-dot${index === stepIndex ? " is-current" : ""}`} />
                ))}
              </div>
              <span className="build-tutorial-count">
                Step {stepIndex + 1} of {STEPS.length}
              </span>
              <button
                type="button"
                className="build-tutorial-end"
                aria-label="End tutorial"
                title="End tutorial"
                onClick={endTutorial}
              >
                <Icon name="close" className="ui-icon--button" />
              </button>
            </div>
            <h3 ref={headingRef} tabIndex={-1}>
              {step.title}
            </h3>
            <p className="build-tutorial-text">{step.text}</p>
            {step.tick && (
              <p className="build-tutorial-tick" role="status">
                {step.done?.(progress) ? (
                  <>
                    <Icon name="check" className="ui-icon--label" /> {step.tick}
                  </>
                ) : (
                  ""
                )}
              </p>
            )}
            <div className="build-tutorial-actions">
              {stepIndex > 0 && (
                <button type="button" className="secondary-button" onClick={back}>
                  Back
                </button>
              )}
              <button type="button" className="primary-button" onClick={next}>
                {stepIndex === STEPS.length - 1 ? "Finish" : "Next"}
              </button>
            </div>
          </section>
        )}
      </>
    ),
  };
}
