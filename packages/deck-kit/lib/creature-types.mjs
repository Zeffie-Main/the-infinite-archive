// #839: the real creature-type names, kept apart from the words one deck's type lines happen to show.
// Derived from the pinned Scryfall cache (data/cards.json, Scryfall oracle-cards 2026-11-19, 347 names): the complete
// names theme-plan's creatureSubtypes() reads off every Commander-legal card face. That helper already drops land,
// artifact and enchantment subtypes (Equipment, Forest, Aura, Background), and the legality filter drops Un-set joke
// words. #852 keeps "Time Lord" as one multi-word name instead of splitting it into "Time" and "Lord"; every other
// name is one type-line word, with hyphens and apostrophes kept ("Assembly-Worker", "Urza's").
// scripts/speed-claims-822.mjs re-derives the list from the cache and reports any difference; regenerate it when it does.
// Only creature names may match Changeling. The other complete names (Equipment, Aura, Forest, planeswalker names)
// are below: a clause naming one is modelled, and a clause naming any name outside KNOWN_SUBTYPE_VOCABULARY is not.
export const CREATURE_TYPE_VOCABULARY = new Set([
  "Advisor", "Aenar", "Aetherborn", "Alien", "Ally", "Andorian", "Android", "Angel", "Antelope", "Ape", "Archer",
  "Archon", "Armadillo", "Artificer", "Assassin", "Assembly-Worker", "Astartes", "Atog", "Aurochs", "Avatar", "Azra",
  "Badger", "Bajoran", "Barbarian", "Bard", "Basilisk", "Bat", "Bear", "Beast", "Beaver", "Beeble", "Beholder",
  "Berserker", "Betazoid", "Bird", "Bison", "Boar", "Bolian", "Borg", "Brikar", "Bringer", "Brushwagg", "C'tan",
  "Caitian", "Camel", "Capybara", "Cardassian", "Carrier", "Cat", "Centaur", "Child", "Chimera", "Citizen", "Cleric",
  "Clown", "Cockatrice", "Construct", "Coward", "Coyote", "Crab", "Crocodile", "Custodes", "Cyberman", "Cyclops",
  "Dalek", "Dauthi", "Demigod", "Demon", "Denobulan", "Detective", "Devil", "Dinosaur", "Djinn", "Doctor", "Dog",
  "Dragon", "Drake", "Dreadnought", "Drix", "Drone", "Druid", "Dryad", "Dwarf", "Echidna", "Edosian", "Efreet", "Egg",
  "El-Aurian", "Elder", "Eldrazi", "Elemental", "Elephant", "Elf", "Elk", "Employee", "Eternal", "Excalbian", "Eye",
  "Faerie", "Ferengi", "Ferret", "Fish", "Flagbearer", "Fox", "Fractal", "Frog", "Fungus", "Gamer", "Gamma",
  "Gargoyle", "Germ", "Giant", "Giraffe", "Gith", "Glimmer", "Gnoll", "Gnome", "Goat", "Goblin", "God", "Golem",
  "Gorgon", "Gorn", "Gremlin", "Griffin", "Guest", "Hag", "Halfling", "Hamster", "Harpy", "Hedgehog", "Hellion",
  "Hero", "Hippo", "Hippogriff", "Hirogen", "Homarid", "Homunculus", "Horror", "Horse", "Human", "Hydra", "Hyena",
  "Illusion", "Illyrian", "Imp", "Incarnation", "Inhuman", "Inkling", "Inquisitor", "Insect", "Jackal", "Jellyfish",
  "Jem'Hadar", "Juggernaut", "Kangaroo", "Kavu", "Kelpien", "Kirin", "Kithkin", "Klingon", "Knight", "Kobold", "Kor",
  "Kraken", "Kree", "Kwejian", "Lamia", "Lammasu", "Lanthanite", "Leech", "Lemur", "Leviathan", "Lhurgoyf", "Licid",
  "Lizard", "Lobster", "Manticore", "Masticore", "Medusan", "Melkotian", "Mercenary", "Merfolk", "Metathran",
  "Minion", "Minotaur", "Mite", "Mole", "Monger", "Mongoose", "Monk", "Monkey", "Moogle", "Moonfolk", "Mount", "Mouse",
  "Mutant", "Myr", "Mystic", "Na'kuhl", "Nautilus", "Necron", "Nephilim", "Nightmare", "Nightstalker", "Ninja",
  "Noble", "Noggle", "Nomad", "Nymph", "Ocampa", "Octopus", "Officer", "Ogre", "Ooze", "Orc", "Orgg", "Orion", "Otter",
  "Ouphe", "Ox", "Oyster", "Pangolin", "Peasant", "Pegasus", "Performer", "Pest", "Phelddagrif", "Phoenix",
  "Phyrexian", "Pilot", "Pirate", "Plant", "Platypus", "Porcupine", "Possum", "Praetor", "Primarch", "Processor", "Q",
  "Qu", "Rabbit", "Raccoon", "Ranger", "Rat", "Rebel", "Reflection", "Rhino", "Rigger", "Robot", "Rogue", "Romulan",
  "Sable", "Salamander", "Samurai", "Sand", "Saproling", "Satyr", "Scarecrow", "Scientist", "Scorpion", "Scout",
  "Seal", "Serpent", "Shade", "Shaman", "Shapeshifter", "Shark", "Sheep", "Shi'ar", "Siren", "Skeleton", "Skrull",
  "Skunk", "Slith", "Sliver", "Sloth", "Slug", "Snail", "Snake", "Soldier", "Soltari", "Sorcerer", "Spawn", "Specter",
  "Spellshaper", "Sphinx", "Spider", "Spike", "Spirit", "Sponge", "Spy", "Squid", "Squirrel", "Starfish", "Surrakar",
  "Survivor", "Symbiote", "Synth", "Talaxian", "Talosian", "Tamarian", "Tellarite", "Thalakos", "Tholian", "Thopter",
  "Thrull", "Tiefling", "Time Lord", "Tosk", "Toy", "Treefolk", "Tribble", "Trill", "Trilobite", "Troll", "Turtle",
  "Tyranid", "Unicorn", "Utrom", "Vampire", "Varmint", "Vau-N'Akat", "Vedalken", "Villain", "Volver", "Vorta",
  "Vulcan", "Wall", "Walrus", "Warlock", "Warrior", "Weasel", "Weird", "Werewolf", "Whale", "Wizard", "Wolf",
  "Wolverine", "Wombat", "Worm", "Wraith", "Wurm", "Xindi", "Yeti", "Zombie", "Zubera",
].map(word => word.toLowerCase()));

// #839: every other complete subtype name on a Commander-legal type line (same cache, same 2026-11-19 date): land,
// artifact, enchantment, battle, planeswalker and saga names. Creature names are not repeated here.
export const NONCREATURE_SUBTYPE_VOCABULARY = new Set([
  "Adventure", "Ajani", "Aminatou", "Angrath", "Arcane", "Arlinn", "Arzakon", "Ashiok", "Attraction", "Aura",
  "Background", "Bahamut", "Basri", "Bobblehead", "Bolas", "Book", "Calix", "Cartouche", "Case", "Cave", "Chandra",
  "Class", "Clue", "Comet", "Communicator", "Curse", "Dack", "Dakkon", "Daretti", "Davriel", "Dellian", "Desert",
  "Dihada", "Domri", "Dovin", "Dyfed", "Ellywick", "Elminster", "Elspeth", "Equipment", "Estrid", "Feroz", "Food",
  "Forest", "Fortification", "Freyalise", "Garruk", "Gate", "Gideon", "Greensleeves", "Grist", "Guff", "Huatli",
  "Infinity", "Island", "Jace", "Jared", "Jaya", "Jeska", "Kaito", "Karn", "Kasmina", "Kaya", "Kiora", "Koth",
  "Lair", "Lesson", "Liliana", "Locus", "Lolth", "Lukka", "Mine", "Minsc", "Mordenkainen", "Mountain", "Nahiri",
  "Narset", "Niko", "Nissa", "Nixilis", "Oko", "Omen", "Plains", "Plan", "Planet", "Power-Plant", "Powerstone",
  "Quintorius", "Ral", "Room", "Rowan", "Rune", "Saga", "Saheeli", "Samut", "Sarkhan", "Serra", "Shrine", "Siege",
  "Sifa", "Sivitri", "Sorin", "Spacecraft", "Sphere", "Stone", "Swamp", "Szat", "Tamiyo", "Tasha", "Teferi", "Teyo",
  "Tezzeret", "Thomil", "Tibalt", "Tower", "Town", "Trap", "Treasure", "Tyvar", "Ugin", "Urza", "Urza's", "Vehicle",
  "Venser", "Vivien", "Vraska", "Vronos", "Will", "Windgrace", "Worzel", "Wrenn", "Xenagos", "Yanggu", "Yanling",
  "Zariel",
].map(word => word.toLowerCase()));
export const KNOWN_SUBTYPE_VOCABULARY = new Set([...CREATURE_TYPE_VOCABULARY, ...NONCREATURE_SUBTYPE_VOCABULARY]);

// #852: read complete names off a type line's tail. The longest known name wins, so "Time Lord" stays one name while
// "Urza's Mine" stays two names ("Urza's" and "Mine" are separate subtypes printed side by side). A word outside the
// vocabulary stays a single lowercase word, so an unknown subtype still reads as unknown instead of being dropped.
const SUBTYPE_NAMES_BY_LENGTH = [...KNOWN_SUBTYPE_VOCABULARY]
  .map(name => ({ name, words: name.split(' ') }))
  .sort((left, right) => right.words.length - left.words.length || right.name.length - left.name.length);

export function readSubtypeName(words, start) {
  for (const entry of SUBTYPE_NAMES_BY_LENGTH) {
    if (entry.words.every((word, offset) => words[start + offset]?.toLowerCase() === word)) return { name: entry.name, length: entry.words.length };
  }
  return null;
}

export function joinSubtypeWords(words) {
  const names = [];
  for (let index = 0; index < words.length;) {
    const found = readSubtypeName(words, index);
    names.push(found?.name ?? words[index].toLowerCase());
    index += found?.length ?? 1;
  }
  return names;
}

export function typeLineSubtypeNames(typeLine) {
  return String(typeLine ?? '').split('//').flatMap((face) => {
    const tail = face.split(/[—–]/)[1];
    return tail ? joinSubtypeWords(tail.trim().split(/\s+/).filter(Boolean)) : [];
  });
}
