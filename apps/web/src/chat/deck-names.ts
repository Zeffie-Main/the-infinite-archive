import { DECK_TITLE_MAX_LENGTH } from "@mtg-tool/shared";

const themes: Record<string, readonly [string, string]> = {
  dragon: ["Hoard", "Fire and Wings"],
  goblin: ["Horde", "Goblin Uprising"],
  elf: ["Grove", "Forest Gathering"],
  zombie: ["Legion", "Rise of the Dead"],
  vampire: ["Court", "Blood and Shadows"],
  angel: ["Host", "Wings of Hope"],
  merfolk: ["Tide", "Tides of the Deep"],
  wizard: ["Conclave", "Arcane Assembly"],
  human: ["Alliance", "United Front"],
  cat: ["Pride", "Claws and Courage"],
  dinosaur: ["Stampede", "Ancient Stampede"],
  eldrazi: ["Brood", "Beyond the Void"],
  sliver: ["Hive", "The Shared Hive"],
  ninja: ["Shadows", "Silent Strike"],
  squirrel: ["Hoard", "Forest Uprising"],
  tokens: ["Gathering", "Strength in Numbers"],
  lifegain: ["Grace", "Life Abundant"],
  counters: ["Growth", "Growing Power"],
  graveyard: ["Return", "From the Grave"],
  artifacts: ["Workshop", "Steel and Sparks"],
  enchantments: ["Sanctuary", "Woven Magic"],
  equipment: ["Arsenal", "Armed for Battle"],
  treasure: ["Fortune", "Hidden Riches"],
  spellslinger: ["Spells", "Arcane Fury"],
  landfall: ["Frontier", "The Land Awakens"],
  sacrifice: ["Offering", "A Worthy Sacrifice"],
  mill: ["Archive", "Lost Memories"],
  blink: ["Journey", "Between Worlds"],
  voltron: ["Might", "One Against All"],
  ramp: ["Ascent", "Growing Horizons"],
  "group hug": ["Table", "Shared Fortune"],
};
const themeFor = (key: string) => (Object.hasOwn(themes, key) ? themes[key] : undefined);
const nouns = ["Gambit", "Legacy", "Alliance", "Journey", "Ascent", "Dawn", "Resolve", "Fortune"];
const bounded = (value: string) => value.slice(0, DECK_TITLE_MAX_LENGTH).trimEnd();

export function deckNames(commanders: readonly { name: string }[], requestedThemes: readonly string[]): string[] {
  const commander = commanders[0]?.name || "Commander";
  const front = commander.split(" // ")[0]!;
  const short = front.split(",")[0]!.split(/ (?:the|of) /i)[0]!;
  const hash = Array.from(commander).reduce((value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 0);
  const matched = requestedThemes
    .map((theme) => {
      const key = theme.trim().toLowerCase();
      return (
        themeFor(key) ??
        themeFor(`${key}s`) ??
        (key.endsWith("ves") ? themeFor(`${key.slice(0, -3)}f`) : undefined) ??
        (key.endsWith("es") ? themeFor(key.slice(0, -2)) : undefined) ??
        (key.endsWith("s") ? themeFor(key.slice(0, -1)) : undefined)
      );
    })
    .find(Boolean);
  const noun = matched?.[0] ?? nouns[hash % nouns.length]!;
  const unknown = requestedThemes[0]?.trim();
  const title =
    matched?.[1] ??
    (unknown ? `${unknown.replace(/\b\w/g, (letter) => letter.toUpperCase())} Takeover` : `All Eyes on ${short}`);
  const candidates = [
    commanders.length === 2 ? `${commander} and ${commanders[1]!.name}` : commander,
    `${short.slice(0, DECK_TITLE_MAX_LENGTH - noun.length - 3)}'s ${noun}`,
    title,
  ];
  const result: string[] = [];
  for (const candidate of candidates) {
    let name = bounded(candidate);
    let index = 0;
    while (!name || result.includes(name)) {
      const suffix = nouns[(hash + index++) % nouns.length]!;
      name = bounded(`${short.slice(0, DECK_TITLE_MAX_LENGTH - suffix.length - 3)}'s ${suffix}`);
      if (index > nouns.length) name = bounded(`${suffix} ${index}`);
    }
    result.push(name);
  }
  return result;
}
