import { type ComponentProps, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type AccentPreference, readAccentPreference, writeAccentPreference } from "../accent-preference.js";
import { readCursorPreference, writeCursorPreference } from "../cursor-preference.js";
import { DECK_FORMATS } from "../decks/deck-create-dialog.js";
import { readDeckFormatPreference, writeDeckFormatPreference } from "../deck-format-preference.js";
import { type FoilPreference, readFoilPreference, writeFoilPreference } from "../foil-preference.js";
import { manaSymbolAsset } from "../mana-symbols.js";
import { type MotionPreference, readMotionPreference, writeMotionPreference } from "../motion-preference.js";
import { parseAppRoute, parseSettingsSection, type SettingsSection } from "../navigation.js";
import { readPrintingLanguagePreference, writePrintingLanguagePreference } from "../printing-language-preference.js";
import { formatLocalDate } from "../shared/formatting.js";
import { windowDragProps } from "../shared/window-controls.js";
import { focusFirstIn } from "../shared/modal-focus.js";
import { readSpellbookRefreshPreference, writeSpellbookRefreshPreference } from "../spellbook-refresh-preference.js";
import {
  readStartScreenPreference,
  type StartScreenPreference,
  writeStartScreenPreference,
} from "../start-screen-preference.js";
import { readThemePreference, type ThemePreference, writeThemePreference } from "../theme-preference.js";
import { LocalAiControls } from "./local-ai-controls.js";
import { MaintenanceSection } from "./MaintenanceSection.js";
import { SettingsRow, SettingsSegments, SettingsSwitch } from "./settings-row.js";
import "./settings-overlay.css";

declare const __APP_VERSION__: string;

export const labels: Record<SettingsSection, string> = {
  display: "Appearance",
  "cards-and-decks": "Cards and decks",
  "local-ai": "Local AI",
  "card-data": "Card updates",
  backups: "Backups",
  "collection-images": "Offline pictures",
  storage: "Disk space",
  rules: "Commander rules",
  about: "About",
};

const shortLines: Record<SettingsSection, string> = {
  display: "Start screen, colors and animations",
  "cards-and-decks": "New decks, languages and combo check",
  "local-ai": "Optional help for the chat",
  "card-data": "New cards and prices",
  backups: "Keep a safe copy of your work",
  "collection-images": "See your cards without internet",
  storage: "What the app uses",
  rules: "Banned list and rules check",
  about: "Version, credits, licences",
};

const intros: Partial<Record<SettingsSection, string>> = {
  "local-ai":
    "Optional, and off until you turn it on. When the chat can't read a sentence, a language model you downloaded to this PC can try. It works offline and never changes anything without your click.",
  "card-data": "Downloads new cards and prices.",
  backups: "A copy of your binders, decks and wishlists that you can go back to.",
  "collection-images": "Choose pictures to save on this PC so you can see them without internet.",
  storage: "How much room the app takes on this PC.",
  rules: "What the deck check uses. Updated with your cards.",
};

const groups: Array<{ title: string; ids: SettingsSection[] }> = [
  { title: "Everyday", ids: ["display", "cards-and-decks", "card-data", "backups", "collection-images"] },
  { title: "Tools and info", ids: ["storage", "rules", "about", "local-ai"] },
];

function ideaScreenName(): string | undefined {
  const hash = parseSettingsSection(window.location.hash)
    ? typeof window.history.state?.settingsFrom === "string"
      ? window.history.state.settingsFrom
      : ""
    : window.location.hash;
  const route = parseAppRoute(hash);
  if (route.view === "cards") return "Cards";
  if (route.view === "collection") {
    return route.scope === "named" || route.scope === "main" ? "Collections, inside a binder" : "Collections";
  }
  if (route.view === "wishlist") return "Wishlist";
  if (route.view === "decks") {
    if (route.deckId) {
      const buildScreen = document.querySelector(".decks-screen--build");
      if (buildScreen && !buildScreen.closest("[hidden]")) return "Decks, Build mode";
      return "Decks, inside a deck";
    }
    return route.preconId ? "Decks, inside a deck" : "Decks";
  }
  return undefined;
}

function ideaHref(): string {
  const params = new URLSearchParams({ template: "idea.yml" });
  const where = ideaScreenName();
  if (where) params.set("where", where);
  return `https://github.com/Zeffie-Main/the-infinite-archive/issues/new?${params.toString()}`;
}

type AccentChoice = { value: AccentPreference; label: string; swatch?: string; mana?: string };

const accentChoices: AccentChoice[] = [
  { value: "gold", label: "Gold", swatch: "#d3a951" },
  { value: "white", label: "White", swatch: "#e2d9bf" },
  { value: "blue", label: "Blue", swatch: "#6aa9e0" },
  { value: "black", label: "Black", swatch: "#a98fd0" },
  { value: "red", label: "Red", swatch: "#e0795f" },
  { value: "green", label: "Green", swatch: "#74b982" },
  { value: "grey", label: "Grey", swatch: "#b9bcc2" },
];

const guildChoices: AccentChoice[] = [
  { value: "azorius", label: "Azorius", mana: "W/U" },
  { value: "dimir", label: "Dimir", mana: "U/B" },
  { value: "rakdos", label: "Rakdos", mana: "B/R" },
  { value: "gruul", label: "Gruul", mana: "R/G" },
  { value: "selesnya", label: "Selesnya", mana: "G/W" },
  { value: "orzhov", label: "Orzhov", mana: "W/B" },
  { value: "izzet", label: "Izzet", mana: "U/R" },
  { value: "golgari", label: "Golgari", mana: "B/G" },
  { value: "boros", label: "Boros", mana: "R/W" },
  { value: "simic", label: "Simic", mana: "G/U" },
];

function AccentColorRow({
  id,
  title,
  description,
  choices,
  accent,
  onChange,
}: {
  id: string;
  title: string;
  description: string;
  choices: AccentChoice[];
  accent: AccentPreference;
  onChange: (preference: AccentPreference) => void;
}) {
  return (
    <SettingsRow id={id} title={title} description={description}>
      <div
        className="settings-segments"
        role="radiogroup"
        aria-labelledby={`${id}-heading`}
        aria-describedby={`${id}-description`}
      >
        {choices.map((option) => (
          <label key={option.value} className="settings-segment">
            <input
              type="radio"
              name={id}
              value={option.value}
              checked={accent === option.value}
              onChange={() => onChange(option.value)}
            />
            <span className="settings-segment__accent">
              {option.mana ? (
                <img
                  className="mana-symbol"
                  src={`/assets/mana/symbols/${manaSymbolAsset(option.mana)?.file}`}
                  alt=""
                  width={18}
                  height={18}
                />
              ) : (
                <i className="accent-swatch" style={{ backgroundColor: option.swatch }} aria-hidden="true" />
              )}
              {option.label}
            </span>
          </label>
        ))}
      </div>
    </SettingsRow>
  );
}

function FoilShineRow({ foil, onChange }: { foil: FoilPreference; onChange: (preference: FoilPreference) => void }) {
  return (
    <SettingsRow id="foil-shine" title="Foil shine" description="The shine drawn over foil and etched cards.">
      <SettingsSegments
        name="foil-shine"
        value={foil}
        onChange={onChange}
        options={[
          { value: "full", label: "Full" },
          { value: "dim", label: "Dim" },
          { value: "off", label: "Off" },
        ]}
      />
    </SettingsRow>
  );
}

function RestoreDefaultsRow({
  atDefaults,
  restored,
  onRestore,
}: {
  atDefaults: boolean;
  restored: boolean;
  onRestore: () => void;
}) {
  return (
    <SettingsRow
      id="restore-defaults"
      title="Restore defaults"
      description="Puts every choice on this page back to how it was at first."
    >
      <button
        type="button"
        className="safety-action safety-action--quiet"
        aria-disabled={atDefaults || undefined}
        onClick={() => {
          if (!atDefaults) onRestore();
        }}
      >
        Restore defaults
      </button>
      {restored && (
        <span className="settings-restored-status" role="status">
          Defaults restored.
        </span>
      )}
    </SettingsRow>
  );
}

export function SettingsOverlay({
  section,
  trigger,
  onClose,
  onNavigate,
  ...props
}: Omit<ComponentProps<typeof MaintenanceSection>, "view"> & {
  section: SettingsSection | null;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onNavigate: (section: SettingsSection) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const open = section !== null;
  const [motion, setMotion] = useState<MotionPreference>(readMotionPreference);
  const [theme, setTheme] = useState<ThemePreference>(readThemePreference);
  const [accent, setAccent] = useState<AccentPreference>(readAccentPreference);
  const [customCursor, setCustomCursor] = useState(readCursorPreference);
  const [foil, setFoil] = useState<FoilPreference>(readFoilPreference);
  const [startScreen, setStartScreen] = useState<StartScreenPreference>(readStartScreenPreference);
  const [deckFormat, setDeckFormat] = useState(readDeckFormatPreference);
  const [otherLanguages, setOtherLanguages] = useState(readPrintingLanguagePreference);
  const [spellbookRefresh, setSpellbookRefresh] = useState(readSpellbookRefreshPreference);
  const [restoredSection, setRestoredSection] = useState<SettingsSection | null>(null);

  useEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    node.showModal();
    focusFirstIn(node);
    return () => {
      node.close();
      trigger.current?.focus({ preventScroll: true });
    };
  }, [open, trigger]);

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    setRestoredSection(null);
    if (section !== "display") return;
    // Re-read theme, accent and foil when Display opens, so a change made meanwhile shows here.
    setTheme(readThemePreference());
    setAccent(readAccentPreference());
    setFoil(readFoilPreference());
  }, [section]);

  const displayDefaults =
    accent === "gold" &&
    customCursor &&
    foil === "full" &&
    motion === "system" &&
    startScreen === "home" &&
    theme === "dark";
  const cardsAndDecksDefaults = deckFormat === DECK_FORMATS[0].value && !otherLanguages && spellbookRefresh;
  const restoreDisplayDefaults = () => {
    setTheme("dark");
    writeThemePreference("dark");
    setAccent("gold");
    writeAccentPreference("gold");
    setCustomCursor(true);
    writeCursorPreference(true);
    setFoil("full");
    writeFoilPreference("full");
    setMotion("system");
    writeMotionPreference("system");
    setStartScreen("home");
    writeStartScreenPreference("home");
    setRestoredSection("display");
  };
  const restoreCardsAndDecksDefaults = () => {
    setDeckFormat(DECK_FORMATS[0].value);
    writeDeckFormatPreference(DECK_FORMATS[0].value);
    setOtherLanguages(false);
    writePrintingLanguagePreference(false);
    setSpellbookRefresh(true);
    writeSpellbookRefreshPreference(true);
    setRestoredSection("cards-and-decks");
  };

  const { controller } = props;
  const storage = controller.managedStorage.status;
  const providerUpdatedAt = controller.catalogMaintenance?.active?.providerUpdatedAt;
  const attentionStates: Partial<Record<SettingsSection, (string | undefined)[]>> = {
    "card-data": [controller.catalogMaintenance?.refresh.state],
    rules: [controller.rulesMaintenance?.refresh.state],
    backups: [controller.backupMaintenance?.backup.state],
    "collection-images": [controller.mediaMaintenance?.hydrate.state],
    storage: [storage?.supported ? storage.observation.state : undefined],
  };

  return createPortal(
    <dialog
      ref={dialog}
      id="settings-overlay"
      className="settings-overlay"
      role="dialog"
      aria-modal={open ? "true" : undefined}
      aria-labelledby="settings-heading"
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (!(event.target instanceof HTMLElement) || event.target.closest("dialog") !== event.currentTarget) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        if (event.key !== "Tab" || event.defaultPrevented) return;
        const stops = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], summary",
          ),
        ).filter((element) => element.checkVisibility() && element.tabIndex >= 0);
        const first = stops[0];
        const last = stops.at(-1);
        const wrapTo =
          event.shiftKey && event.target === first ? last : !event.shiftKey && event.target === last ? first : null;
        if (wrapTo) {
          event.preventDefault();
          wrapTo.focus();
        }
      }}
    >
      <div className="settings-header" {...windowDragProps()}>
        <h2 id="settings-heading">Settings</h2>
        <button type="button" className="safety-action safety-action--quiet" onClick={onClose}>
          Close
        </button>
      </div>
      <nav className="settings-nav" aria-label="Settings sections">
        {groups.map((group) => (
          <div className="settings-nav__group" key={group.title}>
            <b className="settings-nav__group-title">{group.title}</b>
            {group.ids.map((id) => {
              const states = attentionStates[id];
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={section === id ? "page" : undefined}
                  aria-labelledby={`settings-nav-${id}-label`}
                  aria-describedby={`settings-nav-${id}-description`}
                  onClick={() => onNavigate(id)}
                >
                  <strong id={`settings-nav-${id}-label`}>{labels[id]}</strong>
                  <span id={`settings-nav-${id}-description`}>{shortLines[id]}</span>
                  {states?.includes("running") && <small>Running</small>}
                  {states?.includes("failed") && <small>Failed</small>}
                </button>
              );
            })}
          </div>
        ))}
        <a
          className="safety-action safety-action--quiet settings-nav__support"
          href="https://ko-fi.com/infinitearchive"
          target="_blank"
          rel="noreferrer"
        >
          <img src="/assets/kofi-cup.png" height={20} alt="" />
          Support the app on Ko-fi
        </a>
      </nav>
      <div className="settings-content" ref={content}>
        {section && (
          <div className="settings-section-head">
            <h3 id="settings-section-heading">{labels[section]}</h3>
            {intros[section] && <p>{intros[section]}</p>}
          </div>
        )}
        <MaintenanceSection {...props} view={section} />
        {section === "display" && (
          <div className="settings-panel" data-settings-panel="display">
            <SettingsRow
              id="open-the-app-on"
              title="Open the app on"
              description="The screen you see when the app starts."
            >
              <SettingsSegments
                name="start-screen"
                value={startScreen}
                onChange={(next) => {
                  setStartScreen(next);
                  writeStartScreenPreference(next);
                  setRestoredSection(null);
                }}
                options={[
                  { value: "home", label: "Home" },
                  { value: "cards", label: "Cards" },
                  { value: "collection", label: "Collections" },
                  { value: "decks", label: "Decks" },
                  { value: "wishlist", label: "Wishlist" },
                  { value: "last-used", label: "Last used" },
                ]}
              />
            </SettingsRow>
            <SettingsRow
              id="animations"
              title="Animations"
              description="Follow Windows turns animations off when they are off in Windows."
            >
              <SettingsSegments
                name="animations"
                value={motion}
                onChange={(next) => {
                  setMotion(next);
                  writeMotionPreference(next);
                  setRestoredSection(null);
                }}
                options={[
                  { value: "system", label: "Follow Windows" },
                  { value: "always", label: "Always on" },
                ]}
              />
            </SettingsRow>
            <SettingsRow
              id="theme"
              title="Theme"
              description="System follows the light or dark setting of your computer."
            >
              <SettingsSegments
                name="theme"
                value={theme}
                onChange={(next) => {
                  setTheme(next);
                  writeThemePreference(next);
                  setRestoredSection(null);
                }}
                options={[
                  { value: "dark", label: "Dark" },
                  { value: "light", label: "Light" },
                  { value: "system", label: "System" },
                ]}
              />
            </SettingsRow>
            <AccentColorRow
              id="accent-color"
              title="Accent color"
              description="The color of buttons, highlights and selected items."
              choices={accentChoices}
              accent={accent}
              onChange={(next) => {
                setAccent(next);
                writeAccentPreference(next);
                setRestoredSection(null);
              }}
            />
            <AccentColorRow
              id="guild-theme"
              title="Guild themes"
              description="Two colors together. They change the whole app, not only the buttons."
              choices={guildChoices}
              accent={accent}
              onChange={(next) => {
                setAccent(next);
                writeAccentPreference(next);
                setRestoredSection(null);
              }}
            />
            <SettingsRow
              id="custom-cursor"
              title="Custom cursor"
              description="A gem in your accent color. Turn it off to use your computer's own cursor."
            >
              <SettingsSwitch
                checked={customCursor}
                onChange={(next) => {
                  setCustomCursor(next);
                  writeCursorPreference(next);
                  setRestoredSection(null);
                }}
              />
            </SettingsRow>
            <FoilShineRow
              foil={foil}
              onChange={(next) => {
                setFoil(next);
                writeFoilPreference(next);
                setRestoredSection(null);
              }}
            />
            <RestoreDefaultsRow
              atDefaults={displayDefaults}
              restored={restoredSection === "display"}
              onRestore={restoreDisplayDefaults}
            />
          </div>
        )}
        {section === "cards-and-decks" && (
          <div className="settings-panel" data-settings-panel="cards-and-decks">
            <SettingsRow
              id="new-decks-start-as"
              title="New decks start as"
              description="The format already chosen when you make a new deck. You can still change it for each deck."
            >
              <SettingsSegments
                name="deck-format"
                value={deckFormat}
                onChange={(next) => {
                  setDeckFormat(next);
                  writeDeckFormatPreference(next);
                  setRestoredSection(null);
                }}
                options={DECK_FORMATS.map((option) => ({ value: option.value, label: option.label }))}
              />
            </SettingsRow>
            <SettingsRow
              id="other-languages"
              title="Show cards in other languages"
              description="When you choose which version of a card to use, also list the ones not in English."
            >
              <SettingsSwitch
                checked={otherLanguages}
                onChange={(next) => {
                  setOtherLanguages(next);
                  writePrintingLanguagePreference(next);
                  setRestoredSection(null);
                }}
              />
            </SettingsRow>
            <SettingsRow
              id="deck-combos"
              title="Check decks for combos"
              description={
                "When you open a deck's bracket, the app sends its card list to the Commander Spellbook website to find combos and extra turns."
              }
            >
              <SettingsSwitch
                checked={spellbookRefresh}
                onChange={(next) => {
                  setSpellbookRefresh(next);
                  writeSpellbookRefreshPreference(next);
                  setRestoredSection(null);
                }}
              />
            </SettingsRow>
            <RestoreDefaultsRow
              atDefaults={cardsAndDecksDefaults}
              restored={restoredSection === "cards-and-decks"}
              onRestore={restoreCardsAndDecksDefaults}
            />
          </div>
        )}
        {section === "local-ai" && (
          <div className="settings-panel" data-settings-panel="local-ai">
            <LocalAiControls active={section === "local-ai"} writeToken={props.writeToken} />
          </div>
        )}
        {section === "about" && (
          <div className="settings-panel" data-settings-panel="about">
            <SettingsRow
              id="version"
              title={`Version ${__APP_VERSION__}`}
              description="New versions are listed on GitHub."
            >
              <a
                className="safety-action safety-action--quiet"
                href="https://github.com/Zeffie-Main/the-infinite-archive/releases/latest"
                target="_blank"
                rel="noreferrer"
              >
                See new versions
              </a>
            </SettingsRow>
            <SettingsRow
              id="send-idea"
              title="Have an idea?"
              description="Opens a short form on GitHub. Nothing is sent until you submit it."
            >
              <a className="safety-action safety-action--quiet" href={ideaHref()} target="_blank" rel="noreferrer">
                Send an idea
              </a>
            </SettingsRow>
          </div>
        )}
        {section === "about" && (
          <>
            <details className="settings-details">
              <summary>Where the data comes from</summary>
              <h4>Card data</h4>
              <p>
                Card data comes from Scryfall
                {providerUpdatedAt ? `, as of ${formatLocalDate(providerUpdatedAt)}` : ""}. Scryfall does not produce or
                endorse The Infinite Archive.
              </p>
              <p>
                Combo data comes from{" "}
                <a href="https://commanderspellbook.com/" target="_blank" rel="noreferrer">
                  Commander Spellbook
                </a>
                .
              </p>
              <p>
                When present, the deck builder also uses card roles from Scryfall Tagger's community tags, official
                precon lists from MTGJSON, reference decks from pfirpfel/commander-decks (Michael Kuenzli, CC BY 4.0)
                and the cEDH Decklist Database (© 2020 AverageDragon, MIT), and lists from your own Forge installation
                (GPL-3.0). These files stay on this PC.
              </p>
            </details>
            <details className="settings-details">
              <summary>Fan content and licences</summary>
              <h4>Fan Content</h4>
              <p>
                The Infinite Archive is unofficial Fan Content permitted under the Fan Content Policy. Not
                approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast.
                ©Wizards of the Coast LLC.
              </p>
              <h4>Licence</h4>
              <p>
                © 2026 NthPhantom10. The Infinite Archive is free software under the{" "}
                <a
                  href="https://github.com/Zeffie-Main/the-infinite-archive/blob/main/LICENSE"
                  target="_blank"
                  rel="noreferrer"
                >
                  GNU General Public License v3.0
                </a>
                , without any warranty. The source code is on GitHub.
              </p>
              <h4>Third-party licences</h4>
              <p>
                The Windows installer places <code>THIRD-PARTY-NOTICES.txt</code>, <code>LICENSE.electron.txt</code>,
                and <code>LICENSES.chromium.html</code> beside the app executable.
              </p>
            </details>
          </>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
