import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROLE_PATTERNS } from './roles.mjs';
import { canBeCommander, isLegendaryCreature, normalizeName } from './util.mjs';
import { searchCards, stripReminderText } from './search.mjs';
import { themePlanRatio } from './review.mjs';
import { strengthParts } from './strength.mjs';

// These are deliberately shallow text and type seeds. They name candidates for a
// human to review; none of them is a reviewed role.
const DISPLAY_LIMIT = 20;
const PRODUCER_VERBS = /\b(?:create|put|add|search|reveal|draw|mill|exile|sacrifice|discard|return|cast|play|copy|populate|proliferate|untap|attach|equip|investigate|gain|scry|surveil)\b/i;
const PAYOFF_SIGNALS = /\b(?:whenever|when|at the beginning|for each|if you control|as long as|instead|additional|costs? [^.]* less|gets? \+|have|has|draw|create|add|you may|win the game|untap|return|exile|sacrifice|loses? life|gain|mill|surveil|scry)\b/i;
const WINCON = /\b(?:you win the game|(?:each|all|target) (?:player|opponent)s? loses? the game)\b/i;
const LORD_KEYWORD = /\b(?:first strike|double strike|deathtouch|trample|lifelink|vigilance|menace|reach|haste|hexproof|indestructible|ward|flying)\b/i;
const LAND_CARD = String.raw`(?:(?:basic )?lands?|Plains|Island|Swamp|Mountain|Forest)`;

// Text themes whose cards often never name the theme. Landfall is the first:
// its ramp spells say "search ... land ... onto the battlefield", not "landfall".
// Each concept names its producer and payoff wording. A known concept is judged
// by its rules only: the generic pattern-plus-verb seed made fetchlands
// "sacrifice" payoffs and counterspells "counters" payoffs. Unknown themes get
// that generic seed only.
const TEXT_THEME_CONCEPTS = new Map([
  ['tokens', {
    aliases: ['token'],
    producers: [
      /\bcreate\b[^.]{0,120}\btokens?\b/i,
      /\bpopulate\b/i,
    ],
    payoffs: [
      /\bwhenever you create (?:one or more )?tokens?\b/i,
      /\btokens? you control\b/i,
      /\bfor each (?:creature )?token you control\b/i,
      /\bwhenever (?:a|an|one or more) (?:creature )?tokens? (?:you control )?(?:enters?|is created|are created)\b/i,
      /\bif you control [^.]{0,80}\btokens?\b/i,
    ],
  }],
  ['landfall', {
    producers: [
      /\bplay (?:(?:an?|one|two|three|up to \w+) )?additional lands?\b/i,
      new RegExp(String.raw`\bsearch your library for[^.]{0,120}\b${LAND_CARD}\b[^.]{0,160}\bput (?:that|those|it|them|one|the)[^.]{0,80}\bonto the battlefield\b`, 'i'),
      new RegExp(String.raw`\bsacrifice [^:.]{1,80}:\s*search your library for[^.]{0,120}\b${LAND_CARD}\b`, 'i'),
      /\bput (?:a|one|two|three|up to \w+|any number of) land cards? from your hand onto the battlefield\b/i,
    ],
    payoffs: [
      /\blandfall\b[^.]{0,80}\bwhenever\b/i,
      /\bwhenever (?:a|one or more|an?) lands? (?:you control )?(?:enters?|is put)\b/i,
    ],
  }],
  ['lifegain', {
    aliases: ['life gain', 'gain life', 'lifelink'],
    producers: [
      // "Whenever you gain life" is the payoff rule below, not a producer.
      /(?<!whenever )\byou gain (?:(?:\d+|x|that much) )?life\b/i,
    ],
    // Lifelink alone is reported apart: it is a source of life, not a
    // lifegain card, so it does not inflate the producer:payoff ratio (#575).
    lifelinkOnly: /\blifelink\b/i,
    payoffs: [
      /\bwhenever you gain life\b/i,
      /\bif you(?:'|’)ve? gained (?:[^.]{0,40} )?life this turn\b/i,
    ],
  }],
  ['spells', {
    aliases: ['spell', 'spellslinger', 'instant and sorcery', 'instants and sorceries'],
    // Instants and sorceries are the theme's fuel; copy effects add more spells.
    producerTypes: /\b(?:Instant|Sorcery)\b/i,
    producers: [
      /\bcopy (?:target|that|the|another) [^.]{0,60}\b(?:instant|sorcery|spell)\b/i,
    ],
    payoffs: [
      /\bwhenever you cast (?:or copy )?(?:an?|one or more) (?:instant or sorcery|instant and sorcery|noncreature) spells?\b/i,
      /\bmagecraft\b/i,
    ],
  }],
  ['extra turns', {
    aliases: ['extra turn'],
    producers: [
      /\btake (?:an|one) extra turn\b/i,
    ],
    payoffs: [
      /\bwhenever you take an extra turn\b/i,
      /\b(?:for each|number of) extra turns?\b/i,
      /\bextra turns? you(?:'ve|’ve| have) taken\b/i,
      /\b(?:haven't|hasn't|have not|has not) begun an extra turn\b/i,
    ],
  }],
  ['bounce', {
    aliases: ['return to hand'],
    producers: [
      /\breturn (?:target|up to \w+|each|all|another|a|one|two|three|any number of) [^.]{1,120}? to (?:your hand|(?:its|their|his or her) owner'?s? hands?)\b/i,
    ],
    payoffs: [
      /\bwhenever (?:a|an|one or more|another) (?:permanent|creature)s?[^.]{0,80}\b(?:is|are) returned to (?:your hand|(?:its|their) owner'?s? hand)\b/i,
      /\bwhenever you return [^.]{0,80}\bto (?:your hand|(?:its|their) owner'?s? hand)\b/i,
    ],
  }],
  ['self-life-loss', {
    aliases: ['self life loss', 'life loss', 'life-loss', 'lose life', 'losing life', "you can't lose", 'you cannot lose', 'cant lose', 'wins by losing'],
    producers: [
      /\byou lose (?:\d+|x|\w+) life\b/i,
      /\byou lose life\b/i,
      /\bpay (?:\d+|x|\w+) life\b/i,
    ],
    payoffs: [
      /\bwhenever you lose life\b/i,
      /\bif you(?:'|’)ve lost life this turn\b/i,
      /\byou can(?:'|’)t lose the game\b/i,
      /\byou cannot lose the game\b/i,
      /\byou don(?:'|’)t lose the game\b/i,
    ],
  }],
  ['blink', {
    aliases: ['flicker'],
    producers: [
      /\bexile [^.]{1,160}?\bthen return (?:it|that card|them|those cards|the exiled card) to the battlefield\b/i,
      /\bexile [^.]{1,160}?\band return (?:it|that card|them|those cards|the exiled card) to the battlefield\b/i,
    ],
    payoffs: [
      // Blinking is only a payoff when the repeated enters trigger does more
      // than burn or gain life: it must draw, ramp, remove or recur something.
      /\bwhen(?:ever)? (?:a|an|one or more|another) (?:creature|permanent)s? (?:you control )?enters?[^.]{0,160}\b(?:draw|search your library|exile|return|destroy|create|copy|untap|add \{|scry|surveil|mill)\b/i,
    ],
  }],
  ['discard', {
    producers: [
      /\b(?:target|each|that|defending|an|any) (?:player|opponent)[^.]{0,60}\bdiscards?\b/i,
      /\bdiscards? (?:their|your) hand\b/i,
      // Channel and cycling discard the card itself as a cost; that is not a
      // discard-theme producer. Own-name uses are normalised to "this card".
      /\bdiscard (?!this card\b|~)(?:a|an|one|two|three|four|five|six|seven|x|\w+) cards?\b/i,
    ],
    payoffs: [
      /\bwhenever (?:an?|each|any) (?:opponent|player) discards?\b/i,
      /\bwhenever you discard\b/i,
      /\bif (?:an?|each|any) (?:opponent|player) (?:has )?discarded\b/i,
      /\bfor each card [^.]{0,40}\bdiscarded\b/i,
    ],
  }],
  ['mill', {
    aliases: ['milling', 'mill everyone', 'milling everyone'],
    producers: [
      /\bmills? (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) cards?\b/i,
      /\b(?:target|each|that|an|any) (?:player|opponent)[^.]{0,40}\bmills?\b/i,
    ],
    payoffs: [
      /\bwhenever (?:a|an|one or more) cards? (?:is|are) (?:put|placed) into (?:a|an opponent'?s|your) graveyard from (?:a|their|your) library\b/i,
      /\bwhenever (?:an?|each|any) (?:opponent|player) mills\b/i,
      /\bwhenever you mill\b/i,
      /\bif [^.]{0,60}\bmilled\b/i,
    ],
  }],
  ['sacrifice', {
    aliases: ['sac outlet', 'aristocrats'],
    producers: [
      /\bsacrifice (?:a|an|one|two|three|another|any number of) [^.:]{1,60}/i,
      /\b(?:target|each|that|defending|an|any) (?:player|opponent)[^.]{0,60}\bsacrifices?\b/i,
    ],
    payoffs: [
      /\bwhenever you sacrifice\b/i,
      /\bwhenever (?:a|an|one or more|another|this (?:creature|permanent) or another) (?:creature|permanent|artifact|enchantment)s?(?: you control)? (?:dies|die)\b/i,
      /\bwhenever (?:a|an|one or more) [^.]{0,60}\bis sacrificed\b/i,
      /\bif you sacrificed\b/i,
    ],
  }],
  ['big creatures', {
    aliases: ['big', 'stompy'],
    producers: [
      // Cost reducers: "Creature spells you cast cost {1} less to cast." (Herald's Horn);
      // "Creature spells you cast with power 4 or greater cost {2} less to cast." (Goreclaw, Terror of Kher Ridges).
      /\bcreature spells you cast (?:with [^.]{0,40} )?cost (?:\{[^}]+\})+ less to cast\b/i,
      // Hand to battlefield: "{R}: You may put a creature card from your hand onto the battlefield." (Sneak Attack);
      // "Put up to two creature cards with mana value 3 or less from among them onto the battlefield." (Collected Company).
      /\bput (?:a|an|up to \w+|any number of) [^.]{0,40}creature cards?[^.]{0,60}\bfrom (?:your hand|among them) onto the battlefield\b/i,
      // Library to battlefield: "Search your library for a green creature card, put it onto the battlefield" (Natural Order).
      /\bsearch your library for (?:a|an|up to \w+) [^.]{0,40}creature cards?[^.]{0,60}\bonto the battlefield\b/i,
    ],
    payoffs: [
      // "if you control a creature with power 4 or greater, draw a card." (Garruk's Uprising);
      // "Creatures you control with power 4 or greater ..." (Goreclaw).
      /\bpower (?:[4-9]|\d{2,}) or (?:greater|more)\b/i,
      // "... where X is the greatest power among creatures you control." (Overwhelming Stampede)
      /\bgreatest power among creatures you control\b/i,
      // "Ferocious — At the beginning of your end step, if you control a creature with power 4 or greater, ..." (Atarka, World Render era)
      /\bferocious\b/i,
    ],
    // Printed power 6 or more: the creature itself is the enabler. "*", "1+*" and other non-numbers are unknown, never big.
    enabler: (card) => isCreature(card) && /^\d+$/.test(String(card.power ?? '')) && Number(card.power) >= 6,
  }],
  ['counters', {
    aliases: ['+1/+1 counters', 'plus one counters', 'counter synergy'],
    producers: [
      /\bput (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) (?:\+1\/\+1|[-+]\d+\/[-+]\d+|[a-z][a-z -]{1,20}) counters? on\b/i,
      /\bput (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) counters? on\b/i,
      /\benters? with (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) (?:\+1\/\+1 )?counters? on (?:it|this creature)\b/i,
      /\bproliferate\b/i,
    ],
    payoffs: [
      /\bwhenever (?:a|an|one or more) (?:\+1\/\+1 |[a-z-]+ )?counters? (?:is|are) put on\b/i,
      // Named counters on the card itself (burden, age, charge) are markers it
      // made for itself, not the theme. +1/+1 counters on it are the theme, so
      // Animar-shaped self-growers still count.
      /\bfor each (?:\+1\/\+1 |[a-z-]+ )?counters? on (?!it\b|this\b|~)/i,
      /\bfor each \+1\/\+1 counters? on\b/i,
      /\bwhenever you put [^.]{0,60} counters? on\b/i,
      /\b(?:creatures?|permanents?) you control with (?:\+1\/\+1 |[a-z-]+ )?counters? on (?:it|them)\b/i,
      /\bif [^.]{0,80} has (?:\+1\/\+1 |[a-z-]+ )?counters? on it\b/i,
    ],
  }],
  ["reanimator", {
    namedOnly: true,
    aliases: ["reanimation","reanimate","creature recursion"],
    producers: [
      /(?:^|[.:—]\s*|\byou (?:may )?|\bthen (?:you )?)mill (?:\d+|x|one|two|three|four|five|half) (?:cards?|of your library)\b/im,
      /\byou (?:and [^.\n]{1,55})? each mill\b|\beach player mills\b/i,
      /\bsurveil \d+\b/i,
      /(?:^|[.:] |\bthen |\byou may )discard (?:a|an|one|two|up to \w+) (?!land cards?\b)(?:\w+ )?cards?\b/im,
      /(?:^|\n)dredge \d+/im,
      /\bsearch your library for [^.\n]{0,65}\bcards? and put (?:it|them|that card) into your graveyard\b/i,
    ],
    payoffs: [
      /\breturn [^.\n]{1,100}\b(?:creature|permanent) cards? from [^.\n]{1,50}\bgraveyards? (?:to|onto) the battlefield\b/i,
      /\breturn (?:this card|it|that card) from your graveyard to the battlefield\b/i,
      /\bput [^.\n]{1,85}\b(?:creature|permanent) cards? from [^.\n]{1,45}\bgraveyards? onto the battlefield\b/i,
      /\benchant creature card in a graveyard\b/i,
    ],
  }],
  ["self mill", {
    namedOnly: true,
    aliases: ["self-mill","mill myself","mill yourself","dredge","self milling"],
    producers: [
      /(?:^|[.:—]\s*|\byou (?:may )?|\bthen (?:you )?)mill (?:\d+|x|one|two|three|four|five|half) (?:cards?|of your library)\b/im,
      /\byou (?:and [^.\n]{1,55})? each mill\b|\beach player mills\b/i,
      /\bsurveil \d+\b/i,
      /(?:^|\n)dredge \d+/im,
    ],
    payoffs: [
      /\bwhenever (?:you mill|[^.\n]{1,35} (?:is|are) put into your graveyard from your library)\b/i,
      /\b(?:for each|number of) (?!cards? named\b)[^.\n]{0,50}\bcards? in your graveyard\b/i,
      /\b(?:delirium|undergrowth|threshold)\b(?= *[—(\n]|$)/im,
      /\b(?:if (?:there are|you have) [^.\n]{1,75} cards? in your graveyard|if you have no cards? in your library|if your library has no cards? in it|if you would draw a card while your library has no cards in it)\b/i,
    ],
  }],
  ["voltron", {
    namedOnly: true,
    aliases: ["commander damage","one big attacker","suit up","single attacker"],
    producers: [
      /\bequipped creature (?:gets (?:\+(?:[2-9x]|\d{2})\/[+-][\dx]+|\+1\/\+[1-9])|(?:has|gains) (?:haste|hexproof|shroud|ward|indestructible|protection|lifelink|trample|double strike|menace|flying)|can(?:not|'t) be blocked)\b/i,
      /\btarget creature (?:you control )?(?:phases out|(?:gets [^.\n]{0,30} and )?gains? (?:hexproof|indestructible|protection))\b/i,
      /\benchanted creature (?:gets \+\d|has (?:double strike|hexproof|indestructible|ward|flying|trample)|can't be blocked)\b/i,
    ],
    payoffs: [
      /\b(?:equip abilities|equipment spells) you (?:activate|cast) cost\b/i,
      /\bwhenever (?:an? |one or more )?equipment (?:you control )?(?:enters?|becomes? attached)\b/i,
      /\b(?:attach (?:that equipment|target equipment|any number of [^.\n]+ equipment)|search your library for [^.\n]{0,40}\b(?:equipment|aura or equipment) cards?)\b/i,
      /\b(?:equipped creatures? you control|creatures? you control (?:that are|that's) equipped)\b/i,
      /\bwhenever [^.\n]{1,60} attacks alone\b|(?:^|\n)exalted\b/im,
      /\b(?:each Aura and Equipment attached|for each [^.\n]{0,25}(?:Aura|Equipment) attached)\b/i,
    ],
  }],
  ["enchantments", {
    namedOnly: true,
    aliases: ["enchantress","enchantment","enchantments matter","enchantment tribal","constellation"],
    producerTypes: /\bEnchantment\b/i,
    producers: [
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen |\bwould )create [^.\n]{0,85}\benchantment tokens?\b/im,
    ],
    payoffs: [
      /\b(?:auras? you (?:cast|control)|aura spells you cast) (?:cost|have|gain)\b/i,
      /\b(?:for each aura attached|whenever an? aura [^.\n]{0,40}becomes attached|enchanted creatures? you control)\b/i,
      /\bsearch your library for [^.\n]{0,45}\baura cards?\b/i,
      /\b(?:return|put) [^.\n]{0,55}\baura cards? [^.\n]{0,55}\b(?:battlefield|hand)\b/i,
      /\bwhenever (?:you cast an? enchantment spell|(?:an?|one or more) (?:other )?enchantments? [^.\n]{0,32}enters?)\b/i,
      /\b(?:for each|number of) enchantments? you control\b/i,
      /\b(?:enchantments?(?: spells)? you (?:control|cast) (?:have|cost|can't)|constellation\s*—)/i,
      /\b(?:return|search your library for) [^.\n]{0,60}\benchantment cards?\b/i,
    ],
  }],
  ["control", {
    namedOnly: true,
    aliases: ["control deck","draw go","draw-go","permission","hard control"],
    roles: ["removal","counters","wipes","draw"],
    producers: [],
    payoffs: [
      /\bwhenever you counter a spell\b/i,
      /\b(?:whenever|for each) [^.\n]{0,45}\bspells? (?:is|are) countered\b/i,
      /\b(?:counter target|destroy target|exile target)[^.\n]{0,45}\b(?:draw a card|return this card to its owner's hand)\b/i,
    ],
  }],
  ["lands", {
    namedOnly: true,
    aliases: ["land","lands matter","land matters","land deck","land recursion","lands tribal"],
    producers: [
      /\bplay (?:(?:an?|up to \w+) )?additional lands?\b/i,
      /\bsearch your library for [^.\n]{0,95}\b(?:lands?|plains|islands?|swamps?|mountains?|forests?) cards?[^.\n]{0,140}\b(?:onto|on) the battlefield\b/i,
      /\b(?:put|return) [^.\n]{0,80}\bland cards? from your (?:hand|graveyard) [^.\n]{0,40}\b(?:onto|to) the battlefield\b/i,
      /\byou may play lands from your graveyard\b/i,
    ],
    payoffs: [
      /\blandfall\s*—/i,
      /\bwhenever (?:a |one or more )lands? (?:you control )?(?:enters?|enter|is put|are put|leave|leaves)\b/i,
      /\b(?:for each|number of) lands? (?:you control|in your graveyard)\b/i,
      /\b(?:lands? you control|land cards? in your graveyard) (?:are|have|gain|become|get) [^.\n]{1,55}/i,
      /\bwhenever you sacrifice (?:a|one or more) lands?\b/i,
    ],
  }],
  ["superfriends", {
    namedOnly: true,
    aliases: ["planeswalkers","planeswalker","super friends","walkers","planeswalker tribal"],
    producerTypes: /\bPlaneswalker\b/i,
    producers: [
      /\bproliferate\b/i,
    ],
    payoffs: [
      /\b(?:planeswalkers? you control|planeswalker spells you cast) (?:have|get|are|cost|enter|may|can)\b/i,
      /\b(?:loyalty abilities of|loyalty counters? on) [^.\n]{1,42}\bplaneswalkers?\b/i,
      /\b(?:for each|number of) planeswalkers? you control\b/i,
      /\b(?:search your library for|return) [^.\n]{0,70}\bplaneswalker cards?\b/i,
      /\bwhenever you cast a planeswalker spell\b/i,
    ],
  }],
  ["legends", {
    namedOnly: true,
    aliases: ["legendary","legendary matters","legendary tribal","legends matter","legendary creatures"],
    producerTypes: /\bLegendary\b[^—/\n]*\b(?:Creature|Artifact|Enchantment|Planeswalker|Instant|Sorcery|Battle)\b/i,
    producers: [],
    payoffs: [
      /\bwhenever (?:you cast (?:a|an|one or more) legendary spells?|(?:a|an|one or more) (?:other )?legendary [^.\n]{1,28} (?:enter|enters))\b/i,
      /\b(?:legendary (?:spells|creature spells|permanent spells) you cast cost|legendary (?:creatures|permanents|spells) you control (?:have|get|gain|can't))\b/i,
      /\b(?:for each|number of) legendary (?:creatures?|permanents?) you control\b/i,
      /\bsearch your library for [^.\n]{0,60}\blegendary [^.\n]{0,24}cards?\b/i,
    ],
  }],
  ["flying", {
    namedOnly: true,
    aliases: ["fliers","flyers","flying tribal","flying matters","air force"],
    producers: [
      /(?:^|\n)flying(?:[,\n(]|$)/im,
      /\bcreate [^.\n]{0,100}\btokens? with flying\b/i,
      /\bcreatures? you control (?:have|gain) flying\b/i,
    ],
    payoffs: [
      /\bcreatures? you control with flying (?:get|have|gain|can't)\b/i,
      /\b(?:for each|number of) creatures? with flying you control\b/i,
      /\b(?:whenever (?:one or more|a) creatures? you control with flying (?:attacks?|deals? combat damage)|spells with flying you cast cost)\b/i,
    ],
  }],
  ["equipment", {
    namedOnly: true,
    aliases: ["equip","equipment matters","equipment tribal","equipment deck"],
    producerTypes: /\bEquipment\b/i,
    producers: [
      /\bequipped creature (?:gets|has|gains|can|can't|deals)\b/i,
      /\bcreate [^.\n]{1,100}\bEquipment tokens?\b/i,
    ],
    payoffs: [
      /\b(?:equip abilities|equipment spells) you (?:activate|cast) cost\b/i,
      /\bwhenever (?:an? |one or more )?equipment (?:you control )?(?:enters?|becomes? attached)\b/i,
      /\b(?:attach (?:that equipment|target equipment|any number of [^.\n]+ equipment)|search your library for [^.\n]{0,40}\b(?:equipment|aura or equipment) cards?)\b/i,
      /\b(?:equipped creatures? you control|creatures? you control (?:that are|that's) equipped)\b/i,
    ],
  }],
  ["vehicles", {
    namedOnly: true,
    aliases: ["vehicle","crew","vehicles matter","vehicle tribal"],
    producerTypes: /\bVehicle\b/i,
    producers: [
      /\bcrew [^.\n]{0,65}\bas though (?:its|their) power were\b/i,
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen |\bwould )create [^.\n]{0,85}\bVehicle tokens?\b/im,
    ],
    payoffs: [
      /\b(?:vehicles? (?:spells )?you (?:control|cast) (?:have|gain|get|cost|become|becomes|don't)|creature crews a vehicle)\b/i,
      /\b(?:target vehicle |vehicles? you control )[^.\n]{0,35}\bbecomes? an? [^.\n]{0,35}\bartifact creature\b/i,
      /\b(?:search your library for|return) [^.\n]{0,55}\bvehicle cards?\b/i,
      /\bwhenever this (?:vehicle|card) becomes crewed\b/i,
    ],
  }],
  ["auras", {
    namedOnly: true,
    aliases: ["aura","aura tribal","auras matter","enchanted creatures"],
    producerTypes: /\bAura\b/i,
    producers: [],
    payoffs: [
      /\b(?:auras? you (?:cast|control)|aura spells you cast) (?:cost|have|gain)\b/i,
      /\b(?:for each aura attached|whenever an? aura [^.\n]{0,40}becomes attached|enchanted creatures? you control)\b/i,
      /\bsearch your library for [^.\n]{0,45}\baura cards?\b/i,
      /\b(?:return|put) [^.\n]{0,55}\baura cards? [^.\n]{0,55}\b(?:battlefield|hand)\b/i,
    ],
  }],
  ["artifacts", {
    namedOnly: true,
    aliases: ["artifact","artifact matters","artifact tribal","artifacts matter","artifact synergy"],
    producerTypes: /\bArtifact\b/i,
    producers: [
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen |\bwould )create [^.\n]{0,85}\b(?:artifact|Treasure|Food|Clue|Powerstone|Blood|Map|Gold|Junk) tokens?\b/im,
    ],
    payoffs: [
      /\b(?:improvise\b(?= *[(\n]|$)|affinity for artifacts\b)/im,
      /\b(?:whenever (?:you cast an? artifact spell|(?:an? |one or more )(?:other )?artifacts? (?:you control )?(?:enters?|dies|die|is put|are put))|whenever you sacrifice an artifact)\b/i,
      /\b(?:for each|number of) artifacts? (?:you control|in your graveyard)\b/i,
      /\b(?:artifact spells you cast cost|artifacts you control (?:have|get|are|gain)|metalcraft\s*—)/i,
      /\b(?:return|search your library for) [^.\n]{0,65}\bartifact cards?\b/i,
    ],
  }],
  ["food", {
    namedOnly: true,
    aliases: ["foods","food tokens","food deck"],
    producers: [
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen |\bwould )create [^.\n]{0,85}\bfood tokens?\b/im,
    ],
    payoffs: [
      /\bsacrifice (?:an? |one or more |two |three |x )?foods?(?: tokens?)?\s*:/i,
      /\b(?:whenever you sacrifice (?:an? |one or more )?|for each )foods?\b/i,
      /\bfoods?(?: tokens?)? you (?:control|create) (?:have|gain|can|would|don't|enter)\b/i,
    ],
  }],
  ["clues", {
    namedOnly: true,
    aliases: ["clue","clue tokens","investigate","investigation"],
    producers: [
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen |\bwould )create [^.\n]{0,85}\bclue tokens?\b/im,
      /(?:^|[.,:—]\s*|\byou (?:may )?|\bthen )(?:you )?investigate\b/im,
    ],
    payoffs: [
      /\bsacrifice (?:an? |one or more |two |three |x )?clues?(?: tokens?)?\s*:/i,
      /\b(?:whenever you sacrifice (?:an? |one or more )?|for each )clues?\b/i,
      /\bclues?(?: tokens?)? you (?:control|create) (?:have|gain|can|would|don't|enter)\b/i,
    ],
  }],
  ["burn", {
    namedOnly: true,
    aliases: ["direct damage","face burn","damage spells","ping","pingers"],
    producers: [
      /\bdeals? (?:\d+|x|that much|double that) damage to (?:any target|each opponent|each player|target opponent|target player|that player|their controller)\b/i,
    ],
    payoffs: [
      /\b(?:whenever|if) [^.\n]{1,65}\b(?:noncombat damage|(?:instant or sorcery|red) [^.\n]{0,25}deal(?:s)? damage)\b/i,
      /\bif a source you control would deal damage[^.\n]{0,95}\b(?:instead|additional)\b/i,
      /\bwhenever you cast (?:an? |or copy an? )(?:instant or sorcery|noncreature) spell[^.\n]{0,75}\bdeals? \d+ damage\b/i,
    ],
  }],
  ["group hug", {
    namedOnly: true,
    aliases: ["grouphug","hug deck","symmetrical card draw","help the table","hug"],
    producers: [
      /\beach player (?:may )?(?:draws? (?:an? |one |two |three |x |that many )cards?(?!, then discards?|\s+and loses? \d+ life\b)(?![\s\S]*\bthat player loses \d+ life\b)|(?<=may )search their library for (?:an? |up to \w+ )[^.\n]{0,65}\bland cards?)/i,
      /\bplayers each (?:draw|search|create [^.\n]{0,40}treasure)\b/i,
      /\byou and (?:target|that|an) (?:opponent|player) each (?:draw|create|search)\b/i,
      /\b(?:each|all) players? (?:may play an additional land|draws? an additional card)\b/i,
      /\beach player (?:gains? [^.\n]{0,22} life|may put [^.\n]{0,55}land cards? onto the battlefield)\b/i,
    ],
    payoffs: [
      /\bwhenever an opponent draws (?:a|their second) card[^.\n]{0,80}\b(?:you (?:may )?draw|you create|you gain)\b/i,
    ],
  }],
  ["group slug", {
    namedOnly: true,
    aliases: ["groupslug","slug deck","punisher","table burn","hurt the table"],
    producers: [
      /\b(?:each (?:player|opponent) loses (?:\d+|x|that much) life|deals? (?:\d+|x|that much) damage to each (?:player|opponent))\b/i,
      /\bwhenever (?:a|an) (?:player|opponent) [^.\n]{1,70}\b(?:loses \d+ life|deals \d+ damage to that player)\b/i,
    ],
    payoffs: [
      /\b(?:for each (?:\d+ )?life (?:your opponents?|an opponent) lost|equal to the (?:total )?(?:amount of )?life (?:your opponents?|an opponent|opponents) lost)\b/i,
      /\bwhenever (?:one or more )?opponents? (?:lose|loses) life\b/i,
      /\bif (?:a player|an opponent) would lose life[^.\n]{0,85}\b(?:instead|additional)\b/i,
    ],
  }],
  ["clones", {
    namedOnly: true,
    aliases: ["clone","copy","clones/copy","clone tribal","copy creatures","copy permanents"],
    producers: [
      /\b(?:enter|enters|token that's|becomes?) a copy of [^.\n]{1,70}\b(?:creature|artifact|permanent|enchantment|token|planeswalker|legendary|saga|land)\b/i,
      /\bcreate [^.\n]{0,40}\btokens? (?:that's|that are) (?:a )?cop(?:y|ies) of (?:it|that [^.\n]{1,35}|target [^.\n]{1,35}|each [^.\n]{1,35})/i,
    ],
    payoffs: [
      /\b(?:legend rule["']? doesn't apply to|(?:copy|token) (?:isn't|is not) legendary|copies aren't legendary)\b/i,
      /\bwhenever [^.\n]{0,65}\b(?:becomes a copy|create a token that's a copy|create one or more tokens that are copies)\b/i,
    ],
  }],
  ["pillowfort", {
    namedOnly: true,
    aliases: ["pillow fort","attack taxes","combat taxes","fortress"],
    producers: [
      /\bcreatures? can(?:not|'t) attack you(?: or planeswalkers you control)? unless\b/i,
      /\bcreatures? can(?:not|'t) attack you (?:or|if|this turn)\b/i,
      /\bprevent all combat damage that would be dealt to you\b/i,
      /\bno more than (?:one|two) creatures? can attack you\b/i,
    ],
    payoffs: [
      /\bwhenever [^.\n]{1,65}\battacks? you[^.\n]{0,65}\b(?:draw|deals? \d+ damage|loses? \d+ life|create|return)\b/i,
      /\bif a creature would deal combat damage to you[^.\n]{0,85}\b(?:instead|prevent)\b/i,
    ],
  }],
  ["storm", {
    namedOnly: true,
    aliases: ["storm count","storm combo","storm deck","cast many spells","spell chain"],
    producers: [
      /(?:^|\n)add (?:\{[^}]+\}){2,}/im,
      /\badd [^.\n]{1,45}\bfor each [^.\n]{0,45}\b(?:instant|sorcery|spell)\b/i,
      /\bwhenever you cast (?:an? |or copy an? )(?:instant or sorcery|noncreature)? ?spells?[^.\n]{0,75}\badd \{/i,
      /\b(?:instant and sorcery spells|noncreature spells) you cast cost \{[^}]+\} less\b/i,
    ],
    payoffs: [
      /(?:^|\n)storm(?:\s*\(|\s*$)/im,
      /\b(?:for each|number of) (?:other )?spells? (?:you(?:'ve| have)? |that were )?cast (?:before|this turn)\b/i,
      /\b(?:whenever|when|if) you cast your (?:second|third|fourth) spell (?:each|this) turn\b/i,
      /\b(?:has|have|gains?) storm\b/i,
    ],
  }],
  ["cascade", {
    namedOnly: true,
    aliases: ["cascade deck","cascade matters","cascading","double cascade"],
    producers: [
      /(?:^|\n)cascade\b(?=\s*(?:[,(.\n]|$))/im,
      /\b(?:gains?|has|have) cascade\b/i,
    ],
    payoffs: [
      /\bwhenever you cascade\b/i,
      /\bwhen(?:ever)? you cast (?!this spell\b)[^.\n]{1,65}\bfrom exile\b/i,
      /\bwhenever you cast [^.\n]{0,65}\bif no mana was spent to cast it\b/i,
    ],
  }],
  ["party", {
    namedOnly: true,
    aliases: ["party matters","full party","party deck","cleric rogue warrior wizard"],
    producerTypes: /\bCreature\b[^—/\n]*—[^/\n]*\b(?:Cleric|Rogue|Warrior|Wizard)\b/i,
    producers: [
      /(?:^|\n)changeling\b/im,
    ],
    payoffs: [
      /\b(?:in your party|have a full party|among your party)\b/i,
    ],
  }],
  ["unblockable", {
    namedOnly: true,
    aliases: ["evasion","ninjutsu","saboteurs","unblockable creatures","ninjas-style evasion"],
    producers: [
      /(?:^|\n)(?:this creature |this card )?can(?:not|'t) be blocked(?=[.\n]|$)/im,
      /\b(?:target (?:attacking )?creature|equipped creature|enchanted creature|creatures you control) can(?:not|'t) be blocked\b/i,
      /\bcreate [^.\n]{0,75}\btokens? that can(?:not|'t) be blocked\b/i,
    ],
    payoffs: [
      /(?:^|\n)(?:commander )?ninjutsu [—{]/im,
      /\bwhenever (?:one or more|a|another) [^.\n]{0,12}\bcreatures? you control deals? combat damage to a player[^.\n]{0,120}\b(?:draw|create|exile|return|put|search|mill)\b/i,
      /\bwhenever [^.\n]{0,45}\b(?:attacks? and isn't blocked|isn't blocked)\b/i,
    ],
  }],
  ["combat", {
    namedOnly: true,
    aliases: ["first strike","double strike","extra combat","extra combats","combat matters","first strike/double strike combat"],
    producers: [
      /\b(?:there is|you get) an additional combat phase\b/i,
      /\b(?:creatures? you control|target creature|equipped creature|enchanted creature|attacking creatures?) (?:has|have|gains?|gets? [^.\n]{0,22} and gains?) (?:first strike|double strike)\b/i,
      /(?:^|\n)double strike(?:[,\n(]|$)/im,
    ],
    payoffs: [
      /\bcreatures? (?:you control )?with (?:first|double) strike (?:have|gain|get|deals?)\b/i,
      /\bwhenever [^.\n]{0,75}\b(?:deals? combat damage[^.\n]{0,53}first strike|attacks? for the first time each turn)[^.\n]{0,125}\b(?:additional combat|double strike|untap)\b/i,
    ],
  }],
  ["untap", {
    namedOnly: true,
    aliases: ["tap","untap/tap","tap matters","untap matters","untap combo","tap and untap"],
    producers: [
      /(?:^|[.:—]\s*|\bmay )untap (?:target (?:creature|permanent|artifact|land)|each|all|another|up to \w+|it|them|that permanent)\b/im,
      /\buntap (?:it|them|that permanent|this card)\s*[.\n]/i,
      /\buntap [^.\n]{1,65} you control during each other player's untap step\b/i,
      /\btap (?:another|an) untapped [^.\n]{0,65}\byou control:/i,
    ],
    payoffs: [
      /\bwhenever [^.\n]{0,65}\b(?:becomes|become) (?:tapped|untapped)[^.\n]{0,75}\b(?:draw|create|put (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\d+) \+1\/\+1 counters? on|untap|deals? \d+ damage to (?:each opponent|any target|target)|scry|add \{)\b/i,
      /\b(?:for each|number of) tapped [^.\n]{0,42}\byou control\b/i,
      /\bwhenever you tap [^.\n]{0,50}\bthat isn't being tapped for mana\b/i,
    ],
  }],
  ["exile casting", {
    namedOnly: true,
    aliases: ["cast from exile","play from exile","impulse draw","impulse drawing","exile matters","exile cast"],
    producers: [
      /\bexile [^.\n]{0,75}\b(?:top|library|hand|graveyard)\b[^.\n]{0,50}\.\s*(?:[^.\n]{0,75}\b)?you may (?:play|cast) (?:it|them|that card|those cards|the exiled card|cards exiled)\b/i,
      /(?:^|\n)(?:cascade|discover \d+|foretell |plot |rebound)(?=[{(\n ]|$)/im,
      /\b(?:until|during) [^.\n]{1,65}\byou may (?:play|cast) (?:the exiled card|cards exiled|(?:any of )?those cards)\b/i,
    ],
    payoffs: [
      /\bwhenever you (?:play|cast) (?!this spell\b)[^.\n]{0,75}\bfrom exile\b/i,
      /\bwhenever you cast (?!this spell\b)[^.\n]{0,65}\bfrom anywhere other than your hand\b/i,
      /\b(?:spells|cards) you (?:cast|play) from exile (?:cost|have|gain)\b/i,
    ],
  }],
  ['infect', {
    namedOnly: true,
    aliases: ['poison', 'poison counters', 'toxic', 'infect/poison', 'poison counter'],
    producers: [
      /(?<!had |lose )\b(?:infect|toxic (?:\d+|x)|poisonous \d+)\b/i,
      /(?<!can't get |can't have |lose |lose all )\bpoison counters?\b(?! or more)/i,
    ],
    payoffs: [
      /\bcorrupted\b/i,
      /\bproliferate\b/i,
      /\bpoisoned\b/i,
      /\bwhenever [^.\n]{0,60}\bpoison counters?\b/i,
    ],
  }],
  ['proliferate', {
    namedOnly: true,
    aliases: ['proliferation', 'proliferating'],
    producers: [
      /\bproliferate\b/i,
    ],
    payoffs: [
      /\bwhenever you proliferate\b/i,
      /\bdouble the number of (?:each kind of )?counters?\b/i,
      /\bif (?:you|one or more|an effect) would (?:put )?[^.\n]{0,80}counters?\b[^.\n]{0,80}\b(?:twice|that many plus|additional)\b/i,
      /\bif one or more [^.\n]{0,30}counters would be put\b/i,
    ],
  }],
  ['wheels', {
    namedOnly: true,
    aliases: ['wheel', 'wheel deck', 'wheeling', 'wheel effects'],
    producers: [
      /\beach player (?:discards|shuffles) (?:their|his or her) hand\b[^\n]{0,140}\bdraws?\b/i,
      /\bdiscards? (?:your|their) hands?,? (?:then|and) draws?\b/i,
      /\bshuffles? (?:their|your) hands?[^.\n]{0,60} into (?:their|your) librar(?:y|ies)[^\n]{0,40}\bdraws?\b/i,
    ],
    payoffs: [
      /\bwhenever (?:an opponent|a player|you|each opponent) draws? (?:a|one or more|their second|your second|an additional) cards?\b/i,
      /\bwhenever [^.\n]{0,30}\bdiscards? (?:a|one or more|a noncreature, nonland) cards?\b/i,
    ],
  }],
  ['stax', {
    namedOnly: true,
    aliases: ['prison', 'tax', 'taxes', 'hatebears', 'stax/prison'],
    producers: [
      /\b(?:permanents?|creatures|artifacts|lands)\b[^.\n]{0,30} don't untap during their controllers' untap steps?\b/i,
      /\bplayers can(?:'t|not) untap more than\b/i,
      /\b(?:each (?:player|opponent)|players|(?:your )?opponents|a player|each player who [^.\n]{0,60}) can(?:'t|not) (?:cast more than one|cast spells from|draw more than one|search librar)/i,
      /\b(?<!this )(?:spells|activated abilities)\b(?![^.\n]{0,40}\byou\b)(?![^.\n]{0,60}\bthat targets?\b)[^.\n]{0,60} costs? \{\d\} more to (?:cast|activate)\b/i,
      /\b(?:opponents (?:control|play)|(?:artifacts|creatures|lands|permanents)) enter (?:the battlefield )?tapped\b/i,
      /\bactivated abilities of (?!this|that|it\b|enchanted|target|equipped)[^.\n]{0,70}can't be activated\b/i,
      /\bat the beginning of each (?:player's|opponent's) upkeep, that player sacrifices\b/i,
    ],
    payoffs: [],
  }],
  ['sea creatures', {
    namedOnly: true,
    aliases: ['sea creature', 'sea monsters', 'sea monster', 'sea creature tribal'],
    producerTypes: /\bCreature\b[^—/\n]*—[^/\n]*\b(?:Kraken|Leviathan|Octopus|Serpent|Whale|Shark|Squid|Jellyfish|Nautilus)\b/i,
    producers: [],
    payoffs: [
      /\b(?:krakens?|leviathans?|octopus(?:es)?|serpents?)(?:,| or| and)/i,
    ],
  }],
]);

// #1956: guessed-only mechanic concepts. They are resolved only through the
// guessed seed path, so a typed theme with the same words keeps its rules.
const GUESSED_TEXT_THEME_CONCEPTS = new Map([
  ['artifacts', {
    aliases: ['artifact'],
    producerTypes: /\bArtifact\b/i,
    producers: [
      /\bcreate\b[^.]{0,120}\bartifact tokens?\b/i,
      /\bsearch your library for[^.]{0,120}\bartifact card\b/i,
    ],
    payoffs: [
      /\bwhenever you cast (?:an?|one or more) artifact spells?\b/i,
      /\bwhenever (?:a|an|another|one or more) (?:nontoken )?artifacts? (?:you control )?(?:enters?|enter)\b/i,
      /\bartifacts you control\b/i,
      /\bfor each artifact you control\b/i,
      /\bartifacts? spells? you cast\b/i,
      /\baffinity for artifacts\b/i,
      /\bsacrifice (?:a|an|another) artifacts?\b/i,
    ],
  }],
  ['enchantments', {
    aliases: ['enchantment'],
    producerTypes: /\bEnchantment\b/i,
    producers: [
      /\bcreate\b[^.]{0,120}\benchantment tokens?\b/i,
      /\bsearch your library for[^.]{0,120}\benchantment card\b/i,
      /\benchantments? cards? from your (?:graveyard|hand)\b/i,
    ],
    payoffs: [
      /\bwhenever you cast (?:an?|one or more) enchantment spells?\b/i,
      /\bwhenever (?:a|an|another|one or more) (?:nontoken )?enchantments? (?:you control )?(?:enters?|enter)\b/i,
      /\benchantments you control\b/i,
      /\bfor each enchantment you control\b/i,
      /\benchantments? spells? you cast\b/i,
      /\bsacrifice (?:a|an|another) enchantments?\b/i,
    ],
  }],
  ['creature spells', {
    aliases: ['creature spell'],
    producerTypes: /\bCreature\b/i,
    producers: [],
    payoffs: [
      /\bwhenever you cast (?:a|one or more) creature spells?\b/i,
      /\bcreature spells you cast cost\b/i,
      /\beach creature spell you cast\b/i,
      /\bcast (?:a )?creature spells? from\b/i,
    ],
  }],
  ['graveyard', {
    producers: [
      /\byou mill\b/i,
      /\bmill (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\w+) cards?\b/i,
      /\bsurveil\b/i,
      /\bdiscard (?:a|an|one|two|three|four|five|six|seven|x|\w+) cards?\b/i,
      /\bdiscard your hand\b/i,
      /\bput (?:the )?top [^.]{0,40}cards? of your library into your graveyard\b/i,
    ],
    payoffs: [
      /\bfrom your graveyard\b/i,
      /\bin your graveyard\b/i,
      /\bflashback\b/i,
      /\b(?:escape|disturb|jump-start|aftermath|retrace|dredge|unearth|embalm|eternalize|encore)\b/i,
    ],
  }],
]);

function normalizeTheme(theme) {
  return String(theme).trim().toLowerCase().replace(/[’‘]/g, "'");
}

function textThemeKey(theme) {
  const raw = normalizeTheme(theme);
  return /s$/i.test(raw) && !/ss$/i.test(raw) ? raw.slice(0, -1) : raw;
}

const TYPED_TEXT_THEME_ALIASES = new Map();
const NAMED_TEXT_THEME_ALIASES = new Map();
const GUESSED_TEXT_THEME_ALIASES = new Map();
for (const [concept, rules] of TEXT_THEME_CONCEPTS) {
  const target = rules.namedOnly ? NAMED_TEXT_THEME_ALIASES : TYPED_TEXT_THEME_ALIASES;
  for (const alias of [concept, ...(rules.aliases ?? [])]) {
    const key = textThemeKey(alias);
    if (!target.has(key)) target.set(key, concept);
  }
}
for (const [concept, rules] of GUESSED_TEXT_THEME_CONCEPTS) {
  for (const alias of [concept, ...(rules.aliases ?? [])]) {
    const key = textThemeKey(alias);
    if (!GUESSED_TEXT_THEME_ALIASES.has(key)) GUESSED_TEXT_THEME_ALIASES.set(key, concept);
  }
}
const TEXT_THEME_ALIASES = new Map([...TYPED_TEXT_THEME_ALIASES, ...NAMED_TEXT_THEME_ALIASES]);

function conceptRulesFor(concept, guessed = false) {
  if (!concept) return null;
  if (guessed) return GUESSED_TEXT_THEME_CONCEPTS.get(concept) ?? TEXT_THEME_CONCEPTS.get(concept);
  return TEXT_THEME_CONCEPTS.get(concept);
}

// #686: the bounce and extra-turn payoff rules match one real card each on the
// 2026-11-18 card data. Expose that sample size and never read a precision or
// ratio bar from a single match: the result stays a seed suggestion.
const PAYOFF_SAMPLE_CONCEPTS = new Set(['bounce', 'extra turns']);
const MIN_PRECISION_SAMPLE = 2;

function payoffRuleSample(cards, concept, guessed = false) {
  const rules = conceptRulesFor(concept, guessed)?.payoffs ?? [];
  const { entries } = searchCards(cards, { legal: true });
  const names = new Set();
  let unknownCards = 0;
  for (const { card } of entries) {
    if (typeof card?.oracle_text !== 'string') {
      unknownCards += 1;
      continue;
    }
    const text = conceptMatchText(card, concept, guessed);
    if (!rules.some((rule) => rule.test(text))) continue;
    const name = normalizeName(card.name);
    if (name) names.add(name);
  }
  const n = names.size;
  const status = unknownCards ? 'unknown' : 'suggestion';
  const note = unknownCards
    ? `${unknownCards} legal card(s) have no rules text, so the sample is incomplete`
    : n < MIN_PRECISION_SAMPLE
      ? 'fewer than two real payoffs; no precision or ratio bar is measured'
      : 'not hand-read; no precision bar is claimed';
  return { n, scope: 'legal Commander cards', precision: null, status, note };
}

// The committed playbook store covers the typed concepts; named-only and guessed concepts are not playbooks.
export const TEXT_THEME_CONCEPT_IDS = [...TEXT_THEME_CONCEPTS].filter(([, rules]) => !rules.namedOnly).map(([concept]) => concept);

export function textThemeConcept(theme) {
  return TEXT_THEME_ALIASES.get(textThemeKey(theme)) ?? null;
}

export function guessedTextThemeConcept(theme) {
  const key = textThemeKey(theme);
  return GUESSED_TEXT_THEME_ALIASES.get(key) ?? TYPED_TEXT_THEME_ALIASES.get(key) ?? null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A card's own name in its rules text refers to the card itself. Treating it as
// "this card" lets the concept rules drop self-referencing matches.
export function conceptText(card) {
  let text = String(card?.oracle_text ?? '');
  const name = String(card?.name ?? '').trim();
  if (!name) return text;
  const names = new Set();
  for (const face of name.split(/\s*\/\/\s*/)) {
    names.add(face);
    // Legendary cards often use only the part before the comma in their text.
    const short = face.split(',')[0].trim();
    if (short) names.add(short);
  }
  for (const ownName of [...names].sort((left, right) => right.length - left.length)) {
    text = text.replace(new RegExp(`(?<!\\w)${escapeRegExp(ownName)}(?!\\w)`, 'gi'), 'this card');
  }
  return text;
}

// Food and other token reminder text can describe a life gain the card does
// not cause. Only lifegain needs reminder text stripped; other concepts
// (fabricate, dredge, connive) use it for the card's own keyword.
function conceptMatchText(card, concept, guessed = false) {
  const text = conceptText(card);
  // Named-only rules read reminder-stripped text line by line, keeping the
  // Oracle line breaks that separate keywords and abilities. The existing
  // typed and guessed concepts keep their original text form.
  if (conceptRulesFor(concept, guessed)?.namedOnly) return text.split('\n').map(stripReminderText).join('\n');
  if (['artifacts', 'enchantments', 'graveyard'].includes(concept)) return stripReminderText(text);
  if (concept === 'lifegain') return stripReminderText(text);
  if (concept === 'self-life-loss') {
    // Ward costs are paid by the opponent, so they are not self-life-loss.
    return text
      .replace(/\bWard\s*(?:—|–|-)\s*[^.]*/gi, ' ')
      .replace(/\bWard\s*\{[^}]*\}/gi, ' ');
  }
  if (concept === 'counters') return stripSelfNamedCounters(text);
  if (concept === 'big creatures') return bigCreatureRewardText(text);
  return text;
}

// Power thresholds on an opponent's creature, a blocker, or a cost/crew do not
// reward your big creatures. Strip reminder text first, then only the offending
// wording so a card with one bad and one good clause keeps its reward match.
function bigCreatureRewardText(text) {
  const power = String.raw`(?:[4-9]|\d{2,})`;
  const threshold = String.raw`power\s+${power}\s+or\s+(?:greater|more)`;
  const bad = [
    new RegExp(String.raw`\b(?:destroy|exile|tap|sacrifice|return|gain control of)\b[^.!?\n:]{0,120}?\bcreatures?\s+(?!you control\b)[^.!?\n:]{0,40}?\b${threshold}\b`, 'gi'),
    new RegExp(String.raw`\b(?:tap|sacrifice)\b[^.!?\n:]{0,120}?\btotal ${threshold}\b`, 'gi'),
    new RegExp(String.raw`\bfights?\s+(?:up to one |target |another )?(?:creature|permanent)\b[^.!?\n:]{0,50}?\b${threshold}\b`, 'gi'),
    new RegExp(String.raw`\bdeals?\s+[^.!?\n:]{0,60}?\bdamage to\s+(?:target |each |all )?(?:other )?creature\b[^.!?\n:]{0,15}?\b${threshold}\b`, 'gi'),
    new RegExp(String.raw`\bcan['’]t be blocked by\b[^.!?\n:]{0,60}?\bcreatures?\s+(?:with\s+)?${threshold}\b`, 'gi'),
    new RegExp(String.raw`\bcan['’]t block\b[^.!?\n:]{0,60}?\bcreatures?\s+(?:with\s+)?${threshold}\b`, 'gi'),
    new RegExp(String.raw`\bput target creature\b[^.!?\n:]{0,80}?\b${threshold}\b[^.!?\n:]{0,80}?\bon (?:the )?(?:bottom|top) of\b`, 'gi'),
    new RegExp(String.raw`\b(?:opponents?(?: who)?|each player who) controls? a creature with ${threshold}`, 'gi'),
    new RegExp(String.raw`\bcreatures? with ${threshold} (?:your opponents control|attacks? you\b)`, 'gi'),
  ];
  let masked = stripReminderText(text);
  for (const pattern of bad) masked = masked.replace(pattern, ' ');
  return masked;
}

// Counting counters on the card itself (burden, age, charge) is not the
// counters theme; it is a self-contained cost or marker. Drop that clause and
// the clause that puts the same named counter on the card, so the card's other
// counter text still counts. +1/+1 counters on the card are the theme and are
// left alone (Animar-shaped self-growers).
function stripSelfNamedCounters(text) {
  const names = new Set();
  for (const match of text.matchAll(/\bfor each (\+1\/\+1 |[a-z][a-z -]{0,20} )?counters? on (?:it\b|this\b|~)/gi)) {
    const name = (match[1] ?? '').trim();
    if (name === '+1/+1') continue;
    names.add(name);
  }
  let stripped = text;
  for (const name of names) {
    const counter = name ? `${escapeRegExp(name)} counters?` : 'counters?';
    stripped = stripped
      .replace(new RegExp(`\\bfor each ${counter} on (?:it\\b|this\\b|~)[^.]*`, 'gi'), ' ')
      .replace(new RegExp(`\\bput (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\\w+) [^.]{0,30}?${counter} on (?:it\\b|this\\b|~)[^.]*`, 'gi'), ' ')
      .replace(new RegExp(`\\benters? with (?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|x|\\w+) [^.]{0,30}?${counter} on (?:it\\b|this\\b|~)[^.]*`, 'gi'), ' ');
  }
  return stripped;
}

// A bounce producer returns a battlefield permanent, not a card from a
// graveyard, a land sacrificed to a karoo ETB, or the card itself.
function bounceProducerIsReal(text) {
  const [rule] = TEXT_THEME_CONCEPTS.get('bounce').producers;
  for (const match of text.matchAll(new RegExp(rule.source, 'gi'))) {
    const clause = match[0];
    if (/\bcards?\b/i.test(clause)) continue;
    if (/\b(?:lands?|Plains|Island|Swamp|Mountain|Forest) you control\b/i.test(clause)) continue;
    if (/\breturn (?:this|~)\b/i.test(clause)) continue;
    if (/\bspell\b/i.test(clause) && !/\b(?:permanent|creature|artifact|enchantment|planeswalker|land|battle)\b/i.test(clause)) continue;
    return true;
  }
  return false;
}

// A saga that exiles itself and returns transformed is not blinking another
// permanent; self-exile that returns untransformed (Deadeye Navigator) is.
function blinkProducerIsReal(text) {
  const rules = TEXT_THEME_CONCEPTS.get('blink').producers;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    for (const rule of rules) {
      if (!rule.test(sentence)) continue;
      const selfExile = /\bexile (?:this|it|~)\b/i.test(sentence);
      if (selfExile && /\b(?:transformed|front face up)\b/i.test(sentence)) continue;
      return true;
    }
  }
  return false;
}

// A blink payoff must reward your creature entering: it must not need the
// creature to have been cast, be a tap/untap or opponent-only trigger, or be a
// one-shot prison/self-bounce trigger.
function blinkPayoffIsReal(text) {
  const [rule] = TEXT_THEME_CONCEPTS.get('blink').payoffs;
  const nonUntapEffect = /\b(?:draw|search your library|exile|return|destroy|create|copy|add \{|scry|surveil|mill)\b/i;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (!rule.test(sentence)) continue;
    if (/\b(?:if you cast it|if it was cast|you cast it)\b/i.test(sentence)) continue;
    if (/\bunder an opponent's control\b/i.test(sentence)) continue;
    if (/\bsacrifice this\b/i.test(sentence)) continue;
    if (/\b(?:destroy|exile|return) (?:it|that creature|that permanent)\b/i.test(sentence)) continue;
    if (/\b(?:destroy|exile|return) this\b/i.test(sentence)) continue;
    if (/\buntap\b/i.test(sentence) && !nonUntapEffect.test(sentence.replace(/\buntap\b/gi, ''))) continue;
    return true;
  }
  return false;
}

const SAME_PLURAL_TYPE = /(?:folk|kin|fish|sheep|samurai|eldrazi|dauthi|soltari|thalakos|aetherborn|vedalken|nephilim|viashino|kavu|kirin|slith|kor|myr)$/i;

export function typeForms(type) {
  if (SAME_PLURAL_TYPE.test(type)) return [type];
  if (/^mouse$/i.test(type)) return [type, 'mice'];
  const forms = new Set([type]);
  if (/[^aeiou]y$/i.test(type)) forms.add(`${type.slice(0, -1)}ies`);
  else if (/fe$/i.test(type)) forms.add(`${type.slice(0, -2)}ves`);
  else if (/f$/i.test(type)) forms.add(`${type.slice(0, -1)}ves`);
  else if (/(?:s|x|z|ch|sh)$/i.test(type)) forms.add(`${type}es`);
  else forms.add(`${type}s`);
  return [...forms];
}

export function typeMatcher(type) {
  return new RegExp(`\\b(?:${typeForms(type).map(escapeRegExp).join('|')})\\b`, 'i');
}

// A wording theme is literal text, with a plural ending allowed on its last word.
function textThemePattern(theme) {
  const raw = String(theme).trim();
  const bases = [raw];
  if (/s$/i.test(raw) && !/ss$/i.test(raw)) bases.push(raw.slice(0, -1));
  const alternation = bases.map((base) => base.split(/\s+/).map(escapeRegExp).join('\\s+')).join('|');
  return new RegExp(`\\b(?:${alternation})s?\\b`, 'i');
}

// Card data carries no creature-type list, so drop the subtypes that other card
// types use. A creature can carry these too (Dryad Arbor is a Land Creature with
// Forest; Faceless One is an Enchantment Creature with Background).
const NON_CREATURE_SUBTYPES = new Set([
  // Land types.
  'cave', 'desert', 'forest', 'gate', 'island', 'lair', 'locus', 'mine', 'mountain',
  'plains', 'planet', 'power-plant', 'sphere', 'swamp', 'tower', 'town', "urza's",
  // Artifact types.
  'attraction', 'blood', 'bobblehead', 'book', 'clue', 'communicator', 'equipment',
  'food', 'fortification', 'gold', 'incubator', 'infinity', 'junk', 'map',
  'powerstone', 'spacecraft', 'stone', 'treasure', 'vehicle',
  // Enchantment types.
  'aura', 'background', 'cartouche', 'case', 'class', 'curse', 'plan', 'role',
  'room', 'rune', 'saga', 'shrine',
]);
export const CREATURE_TYPE_SOURCE = 'type-line subtypes filtered by known land, artifact and enchantment subtypes (card data has no creature-type list)';

export function creatureSubtypes(card) {
  const subtypes = [];
  for (const line of String(card?.type_line ?? '').split(/\s*\/\/\s*/)) {
    if (!/\bCreature\b/i.test(line)) continue;
    const parts = line.split(/\s*[—–]\s*/);
    if (parts.length < 2) continue;
    for (const subtype of parts.slice(1).join(' ').split(/\s+/)) {
      const cleaned = subtype.trim();
      if (cleaned && !NON_CREATURE_SUBTYPES.has(cleaned.toLowerCase())) subtypes.push(cleaned);
    }
  }
  return subtypes;
}

// A few joke and Un-set type lines name ordinary words as creature types
// ("Creature — The Biggest...", "Creature — Lady of Proper Etiquette"). Those
// words are not tribes, so they cannot seed an automatic theme term (#443).
const CREATURE_TYPE_STOP_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'he', 'her',
  'his', 'i', 'if', 'in', 'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of',
  'on', 'or', 'our', 'she', 'so', 'than', 'that', 'the', 'their', 'them',
  'then', 'they', 'this', 'to', 'us', 'was', 'we', 'were', 'with', 'you',
  'your',
  // Only the joke card Elvish Impersonators has it; the word means Elf (#2176).
  'elves',
]);

export function creatureTypes(cards) {
  const types = new Map();
  for (const card of cards) {
    for (const subtype of creatureSubtypes(card)) {
      const key = subtype.toLowerCase();
      if (CREATURE_TYPE_STOP_WORDS.has(key)) continue;
      if (!types.has(key)) types.set(key, subtype);
    }
  }
  return types;
}

function singularCandidates(value) {
  const candidates = [];
  if (value.endsWith('ves')) {
    candidates.push(`${value.slice(0, -3)}f`, `${value.slice(0, -3)}fe`);
  }
  if (value.endsWith('ies')) candidates.push(`${value.slice(0, -3)}y`);
  if (value.endsWith('es')) candidates.push(value.slice(0, -2), value.slice(0, -1));
  else if (value.endsWith('s')) candidates.push(value.slice(0, -1));
  return candidates.filter(Boolean);
}

// #446: a small, sourced map of types that no longer appear on card type lines.
// Cephalid, Naga and Viashino were replaced by the Modern Horizons 3 Oracle
// errata (Scryfall, "Errata Notice: Modern Horizons 3 Type Changes",
// 2024-08-13: https://scryfall.com/blog/errata-notice-modern-horizons-3-type-changes-227).
// Camarid is not a rename: it is a token-only type made by Homarid Spawning
// Bed, and MTG Wiki records no type change (https://mtg.fandom.com/wiki/Camarid).
// Pointing it at the adult type, Homarid, still explains the command instead
// of failing as unknown.
const TYPE_ALIASES = new Map([
  ['camarid', { from: 'Camarid', to: 'Homarid', kind: 'token', source: 'Homarid Spawning Bed' }],
  ['cephalid', { from: 'Cephalid', to: 'Octopus', kind: 'renamed', source: 'Modern Horizons 3 Oracle errata, 2024' }],
  ['naga', { from: 'Naga', to: 'Snake', kind: 'renamed', source: 'Modern Horizons 3 Oracle errata, 2024' }],
  ['viashino', { from: 'Viashino', to: 'Lizard', kind: 'renamed', source: 'Modern Horizons 3 Oracle errata, 2024' }],
]);
const TYPE_LIST_LIMIT = 20;

function knownType(types, key) {
  if (types.has(key)) return types.get(key);
  for (const candidate of singularCandidates(key)) {
    if (types.has(candidate)) return types.get(candidate);
  }
  return null;
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function closestKnownType(names, wanted) {
  const allowed = Math.max(1, Math.min(3, Math.floor(wanted.length / 3)));
  let best = null;
  for (const name of names) {
    const distance = editDistance(wanted, name.toLowerCase());
    if (distance <= allowed && (!best || distance < best.distance)) best = { name, distance };
  }
  return best?.name ?? null;
}

// #446: bounded help for an unknown type. Unusual tribes are the ones with the
// fewest real cards, so list those first instead of dumping every known type.
function typeUsage(cards) {
  const usage = new Map();
  for (const card of cards) {
    if (card?.legalities?.commander !== 'legal' || !isCreature(card)) continue;
    const seen = new Set();
    for (const subtype of creatureSubtypes(card)) {
      const key = subtype.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const current = usage.get(key);
      usage.set(key, { name: current?.name ?? subtype, count: (current?.count ?? 0) + 1 });
    }
  }
  return usage;
}

function rarestRealTypes(cards, limit = TYPE_LIST_LIMIT) {
  const ordered = [...typeUsage(cards).values()].sort((left, right) => left.count - right.count || left.name.localeCompare(right.name));
  return { total: ordered.length, names: ordered.slice(0, limit).map((entry) => entry.name) };
}

// #604: browse legal creature types, most common first. The source line names
// the filter because the card data has no separate creature-type list.
export function tribeTypeList(cards, { colors = null, top = 50, poolQuantities = null } = {}) {
  if (!Number.isInteger(top) || top < 1) throw new Error('tribe-depth --list needs --top 1 or more');
  const { entries } = searchCards(cards, { colors, legal: true, poolQuantities });
  const ordered = [...typeUsage(entries.map((entry) => entry.card)).values()]
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name));
  return {
    schema: 'TribeTypeList',
    source: CREATURE_TYPE_SOURCE,
    colors,
    top,
    total: ordered.length,
    showing: Math.min(top, ordered.length),
    types: ordered.slice(0, top).map(({ name, count }) => ({ name, count })),
  };
}

export function formatTribeTypeList(report) {
  const lines = [
    `Creature types${report.colors ? ` within ${report.colors}` : ''}: ${report.total} (showing ${report.showing}${report.total > report.showing ? ` of ${report.total}` : ''})`,
    `Source: ${report.source}`,
  ];
  for (const entry of report.types) lines.push(`  ${entry.name}: ${entry.count}`);
  if (report.total > report.showing) lines.push(`  +${report.total - report.showing} more types`);
  return lines.join('\n');
}

export function describeTypeAlias(alias, type) {
  if (!alias) return null;
  if (alias.kind === 'renamed') {
    return `${alias.from} was renamed to ${type} by ${alias.source}; showing ${type}.`;
  }
  return `${alias.from} is a token-only creature type (${alias.source}); no card has it on its type line. Its adult type is ${type}; showing ${type}.`;
}

// Resolve one spelling to the type printed on cards. The info form keeps the
// caller's spelling and any map source for the explanation; resolveTribeType
// stays the string helper that plan and shortlist code already imports.
export function resolveTribeTypeInfo(cards, raw, { listTypes = false } = {}) {
  const wanted = String(raw ?? '').trim();
  if (!wanted) throw new Error('tribe-depth needs a creature type');
  const types = creatureTypes(cards);
  const key = wanted.toLowerCase();
  const aliasKey = [key, ...singularCandidates(key)].find((candidate) => TYPE_ALIASES.has(candidate));
  if (aliasKey) {
    const alias = TYPE_ALIASES.get(aliasKey);
    const modern = knownType(types, alias.to.toLowerCase());
    if (modern) return { type: modern, requested: wanted, alias: { ...alias, to: modern } };
  }
  const direct = knownType(types, key);
  if (direct) return { type: direct, requested: wanted, alias: null };
  const names = [...types.values()];
  const closest = closestKnownType(names, key);
  let message = `unknown creature type "${wanted}"; no creature type line in the card data names it.`;
  if (closest) {
    const retired = TYPE_ALIASES.get(closest.toLowerCase());
    const modern = retired?.kind === 'renamed' ? retired.to : null;
    message += ` Closest known type: ${closest}${modern ? ` (now ${modern})` : ''}.`;
  }
  if (aliasKey) {
    const alias = TYPE_ALIASES.get(aliasKey);
    message += ` ${alias.from} is known as ${alias.to}, but the card data has no ${alias.to} type line.`;
  } else if (listTypes) {
    const listing = rarestRealTypes(cards);
    message += listing.total
      ? ` Known types with real legal cards (rarest ${listing.names.length} of ${listing.total}): ${listing.names.join(', ')}.`
      : ' No legal creature type lines are available in the card data, so no type list is known.';
  }
  throw new Error(message);
}

export function resolveTribeType(cards, raw) {
  return resolveTribeTypeInfo(cards, raw).type;
}

export function everyCreatureType(card) {
  const text = String(card?.oracle_text ?? '');
  return /\bchangeling\b/i.test(text) || /\b(?:is|are|becomes?|become) (?:all|every) creature types?\b/i.test(text);
}

export function hasCreatureType(card, type) {
  const wanted = type.toLowerCase();
  return creatureSubtypes(card).some((subtype) => subtype.toLowerCase() === wanted) || everyCreatureType(card);
}

function mentionsType(card, pattern) {
  return pattern.test(String(card?.oracle_text ?? ''));
}

function isCreature(card) {
  return /\bCreature\b/i.test(String(card?.type_line ?? ''));
}

function isCommanderCard(card) {
  return isLegendaryCreature(card) || canBeCommander(card);
}

export function isLord(card, type, pattern) {
  const text = String(card?.oracle_text ?? '');
  if (!(pattern.test(text) || everyCreatureType(card))) return false;
  const forms = typeForms(type).map(escapeRegExp).join('|');
  const pump = `(?:\\+\\d+/\\+?\\d+|${LORD_KEYWORD.source})(?![^.]*until end of turn)`;
  const anthem = `\\s+(?:get|gets|have|has)\\b[^.]{0,80}${pump}`;
  const typed = [
    `(?<!target\\s)\\b(?:other|each other|all)\\s+(?:${forms})(?:\\s+creatures?)?(?:\\s+you control)?${anthem}`,
    `(?<!target\\s)\\b(?:${forms})(?:\\s+creatures?)?\\s+you control${anthem}`,
  ];
  if (typed.some((source) => new RegExp(source, 'i').test(text))) return true;
  // A changeling or "every creature type" card can lord a tribe with generic wording.
  if (!everyCreatureType(card)) return false;
  return new RegExp(`\\b(?:other|all)\\s+creatures?\\s+you control${anthem}`, 'i').test(text);
}

function isWincon(card) {
  return WINCON.test(String(card?.oracle_text ?? ''));
}

// Alternate wins need a named resource before they can be offered. A card whose
// win text names no supported resource is unknown, so it is never a candidate.
// Supports count the source's own cards (the deck when there is one); missing
// card data is unknown, never zero.
function supportText(card) {
  return typeof card?.oracle_text === 'string' ? card.oracle_text : null;
}

function supportName(card) {
  const key = normalizeName(card?.name);
  return key || null;
}

function distinctNames(cards, matches, { exclude = new Set() } = {}) {
  const names = new Map();
  for (const card of cards) {
    const text = supportText(card);
    const key = supportName(card);
    if (text == null || key == null) return null;
    if (exclude.has(key)) continue;
    if (matches(text, card) && !names.has(key)) names.set(key, card.name);
  }
  return [...names.values()].sort();
}

const LIFEGAIN_SOURCE = /(?<!whenever )\byou gain (?:(?:\d+|x|that much) )?life\b|\blifelink\b/i;
// Whole-library dumps are the clear text seed; the three common combo pieces
// only empty the library in the right deck, so they are named rather than
// matched by their partial "exile the top card" wording.
const EMPTY_LIBRARY_TEXT = /\bexile all cards? from your library\b/i;
const EMPTY_LIBRARY_NAMES = new Set(['demonic consultation', 'tainted pact', 'doomsday']);
const EMPTY_LIBRARY_RULE = 'text "exile all cards from your library", or the named limit Demonic Consultation, Tainted Pact, Doomsday';
const TREASURE_PRODUCER = /\bcreate\b[^.]{0,80}\bTreasure tokens?\b/i;
const FELIDAR_RULE = 'cards that gain you life or have lifelink, excluding this wincon and "whenever you gain life" payoffs';
const REVEL_RULE = 'cards that create Treasure tokens, excluding this wincon and Treasure payoffs';
const APPROACH_WIN = /\byou've cast another spell named approach of the second sun this game\b/i;
// Long enough for a real deck's source list; a whole-pool search caps the list.
const SUPPORT_SOURCE_LIMIT = 8;

function emptyLibraryEffectNames(cards) {
  return distinctNames(cards, (text, card) => EMPTY_LIBRARY_TEXT.test(text) || EMPTY_LIBRARY_NAMES.has(supportName(card)));
}

const ALTERNATE_WIN_SUPPORT = [
  {
    // "If you control ten or more Gates with different names, you win the game."
    // (Maze's End, FDN 727.) Different names, so copies do not add to the count.
    requirement: /\bten or more Gates with different names\b/i,
    resource: 'Gates with different names',
    required: 10,
    find(cards) {
      const names = new Set();
      for (const card of cards) {
        if (typeof card?.type_line !== 'string') return null;
        if (!/\bGate\b/i.test(card.type_line)) continue;
        const key = normalizeName(card?.name);
        if (!key) return null;
        names.add(key);
      }
      return [...names].sort();
    },
  },
  {
    // Thassa's Oracle, THB 73:
    // "When this creature enters, look at the top X cards of your library, where X
    // is your devotion to blue. ... If X is greater than or equal to the number of
    // cards in your library, you win the game."
    // Emptying the library is the half a deck can build; the devotion half is not
    // counted, so the support record says so rather than guessing it.
    requirement: /\bif x is greater than or equal to the number of cards in your library, you win the game\b/i,
    resource: 'library-empty effects',
    required: 1,
    rule: EMPTY_LIBRARY_RULE,
    unsupported: ['devotion to blue'],
    find: emptyLibraryEffectNames,
  },
  {
    // Approach of the Second Sun, AKH 4:
    // "If this spell was cast from your hand and you've cast another spell named
    // Approach of the Second Sun this game, you win the game. Otherwise, put
    // Approach of the Second Sun into its owner's library seventh from the top and
    // you gain 7 life."
    // It recycles itself, so one copy in the source is the support.
    requirement: APPROACH_WIN,
    resource: 'Approach of the Second Sun',
    required: 1,
    find: (cards) => distinctNames(cards, (text) => APPROACH_WIN.test(text)),
  },
  {
    // Felidar Sovereign, BFZ 26:
    // "Vigilance ... Lifelink ... At the beginning of your upkeep, if you have 40
    // or more life, you win the game."
    // Count the deck's other lifegain sources; the starting 40 is not a deck
    // resource and Felidar's own lifelink must not be its own support.
    requirement: /\bif you have 40 or more life, you win the game\b/i,
    resource: 'lifegain sources',
    required: 1,
    rule: FELIDAR_RULE,
    sources: true,
    find: (cards, card) => distinctNames(cards, (text) => LIFEGAIN_SOURCE.test(text), { exclude: new Set([supportName(card)]) }),
  },
  {
    // Laboratory Maniac, ISD 61 / Jace, Wielder of Mysteries, WAR 54:
    // "If you would draw a card while your library has no cards in it, you win the
    // game instead."
    // Both need an empty library; count the effects that can empty it.
    requirement: /\bif you would draw a card while your library has no cards in it, you win the game instead\b/i,
    resource: 'library-empty effects',
    required: 1,
    rule: EMPTY_LIBRARY_RULE,
    find: emptyLibraryEffectNames,
  },
  {
    // Revel in Riches, XLN 117:
    // "Whenever a creature an opponent controls dies, create a Treasure token. ...
    // At the beginning of your upkeep, if you control ten or more Treasures, you
    // win the game."
    // Count only Treasure producers: a payoff that merely says "Treasure" and
    // Revel itself are not sources of the ten Treasures.
    requirement: /\bif you control ten or more treasures, you win the game\b/i,
    resource: 'Treasure sources',
    required: 10,
    rule: REVEL_RULE,
    find: (cards, card) => distinctNames(cards, (text) => TREASURE_PRODUCER.test(text), { exclude: new Set([supportName(card)]) }),
  },
];

// The whole pool can feed every one of these wins, so only the theme that feeds one asks for it (#2325).
const ALTERNATE_WIN_THEMES = new Map([['library-empty effects', 'self mill'], ['lifegain sources', 'lifegain']]);

function alternateWinconSupport(card, cards, unknown = false) {
  const text = String(card?.oracle_text ?? '');
  const rule = ALTERNATE_WIN_SUPPORT.find((entry) => entry.requirement.test(text));
  if (!rule) return null;
  const meta = {
    ...(rule.rule ? { rule: rule.rule } : {}),
    ...(rule.unsupported ? { unsupported: rule.unsupported } : {}),
  };
  if (unknown) return { resource: rule.resource, count: null, required: rule.required, supported: false, ...meta, unknown: true };
  const names = rule.find(cards, card);
  if (names == null) return { resource: rule.resource, count: null, required: rule.required, supported: false, ...meta, unknown: true };
  const record = {
    resource: rule.resource,
    count: names.length,
    required: rule.required,
    supported: names.length >= rule.required,
    ...meta,
  };
  if (rule.sources) {
    record.sources = names.slice(0, SUPPORT_SOURCE_LIMIT);
    if (names.length > SUPPORT_SOURCE_LIMIT) record.sources_truncated = true;
  }
  return record;
}

// A type theme's producer makes more of the type or makes it cheaper/castable:
// tokens of the type, cards of the type onto the battlefield, or a cost break or
// mana for spells of the type. A plain member is only the body the payoffs count,
// so it falls through to enabler (#1058). Non-members keep the generic test.
function typeThemeProducer(card, type, pattern) {
  const text = String(card?.oracle_text ?? '');
  if (!pattern.test(text) || !PRODUCER_VERBS.test(text)) return false;
  const forms = typeForms(type).map(escapeRegExp).join('|');
  const typeWord = String.raw`\b(?<!non-)(?:${forms})\b`;
  const more = new RegExp(
    String.raw`\bcreate\b[^.]{0,120}${typeWord}[^.]{0,60}\btokens?\b`
    + String.raw`|\b(?:put|return|search|cast|play|exile)\b[^.]{0,160}${typeWord}[^.]{0,120}\b(?:onto|to) the battlefield\b`
    + String.raw`|${typeWord}[^.]{0,60}\bspells?\b[^.]{0,60}\bcost\b[^.]{0,40}\bless\b`,
    'i',
  );
  // "Add {G}. Spend this mana only to cast Elf spells" spans two sentences.
  const manaForType = new RegExp(
    String.raw`\badd\b[\s\S]{0,100}\b(?:spend|use) this mana only to cast\b[^.]{0,60}${typeWord}`,
    'i',
  );
  if (manaForType.test(text)) return true;
  return text.split(/(?<=[.!?])\s+|\n+/).some((sentence) => pattern.test(sentence) && more.test(sentence));
}

// A known concept is judged only by its rules, so a "sacrifice a creature: ..."
// outlet is not also its own payoff and literal mentions add nothing.
function isProducer(card, { kind, type, pattern, concept = false, conceptProducer = false }) {
  const text = String(card?.oracle_text ?? '');
  if (kind === 'type' && hasCreatureType(card, type)) return typeThemeProducer(card, type, pattern);
  if (kind === 'text' && concept) return conceptProducer;
  return pattern.test(text) && PRODUCER_VERBS.test(text);
}

// A type theme's payoff is a reward for the type itself: a lord, or a trigger
// that cares about the type. A plain member is the body the payoffs count, not a
// producer; the old seed called every member a producer, so with the fixed 1.5
// producers-per-payoff target every tribal deck read 'check' (Giada 26/3, #1058).
// The old generic payoff seed also hid the go-wide engine (#933, P3: 1 producer
// / 17 payoffs for an Elf deck).
function typeThemePayoff(card, type, pattern) {
  const text = String(card?.oracle_text ?? '');
  if (isLord(card, type, pattern)) return true;
  const forms = typeForms(type).map(escapeRegExp).join('|');
  const payoff = new RegExp(
    String.raw`\bwhenever\s+(?:a|an|one or more|another|each|any|target)?\s*(?:other\s+)?(?:${forms})\b`
    + String.raw`|\bwhenever you (?:cast|sacrifice|discard|return|exile)\b[^.]{0,50}\b(?:${forms})\b`
    + String.raw`|\bfor each\s+(?:other\s+)?(?:${forms})\b`
    + String.raw`|\bif you control\s+(?:a|an|one or more|two or more)?\s*(?:other\s+)?(?:${forms})\b`
    + String.raw`|\bas long as you control\s+[^.]{0,40}\b(?:${forms})\b`
    + String.raw`|\b(?:${forms}) you control (?:get|have|are)\b`,
    'i',
  );
  return payoff.test(text);
}

function isPayoff(card, { kind, type, pattern, concept = false, conceptPayoff = false }) {
  if (kind === 'text' && concept) return conceptPayoff;
  if (kind === 'type') return typeThemePayoff(card, type, pattern);
  const text = String(card?.oracle_text ?? '');
  if (!pattern.test(text)) return false;
  return PAYOFF_SIGNALS.test(text);
}

// The draft names one job per card. The roles list on each candidate keeps every
// match for the report, but the plan buckets (and their ratio) use this priority.
export function draftBucket(roles) {
  return ['wincons', 'payoffs', 'producers', 'enablers'].find((bucket) => roles.includes(bucket.slice(0, -1))) ?? null;
}

function candidate(card, themeMatch, roles, winconSupport = null, reviewedRoles = null) {
  return {
    name: card.name,
    ...(reviewedRoles ? { reviewed: reviewedRoles } : {}),
    mana_cost: card.mana_cost ?? null,
    cmc: card.cmc ?? null,
    type_line: card.type_line ?? null,
    theme_match: themeMatch,
    roles,
    wincon_support: winconSupport,
    seed: true,
    // No reference decks here, so this is the popularity half of the search
    // strength signal; unknown popularity contributes zero, never a pass.
    strength: strengthParts(card, { refCount: 0, inclusion: new Map() }).strength,
  };
}

function compareCandidates(a, b) {
  return Number(b.theme_match) - Number(a.theme_match)
    || b.strength - a.strength
    || (a.cmc ?? Infinity) - (b.cmc ?? Infinity)
    || a.name.localeCompare(b.name);
}

function sortedNames(map) {
  return [...map.values()].sort(compareCandidates).map((entry) => entry.name);
}

export function tribeDepth(cards, { type: rawType, colors = null, poolQuantities = null } = {}) {
  const resolved = resolveTribeTypeInfo(cards, rawType, { listTypes: true });
  const type = resolved.type;
  const pattern = typeMatcher(type);
  const { entries, excluded } = searchCards(cards, { colors, legal: true, poolQuantities });
  const buckets = {
    creatures: new Map(),
    lords: new Map(),
    type_matters: new Map(),
    commanders: new Map(),
  };
  const changelings = new Map();
  for (const { card } of entries) {
    const key = normalizeName(card.name);
    const hasType = hasCreatureType(card, type);
    if (hasType && isCreature(card)) {
      const literalSubtype = creatureSubtypes(card).some((subtype) => subtype.toLowerCase() === type.toLowerCase());
      const everyType = everyCreatureType(card);
      if (everyType && !literalSubtype) {
        if (!changelings.has(key)) changelings.set(key, card);
      } else if (!buckets.creatures.has(key)) {
        buckets.creatures.set(key, card);
      }
    }
    if (isLord(card, type, pattern) && !buckets.lords.has(key)) buckets.lords.set(key, card);
    if ((mentionsType(card, pattern) || everyCreatureType(card)) && !buckets.type_matters.has(key)) buckets.type_matters.set(key, card);
    if (hasType && isCommanderCard(card) && !buckets.commanders.has(key)) buckets.commanders.set(key, card);
  }
  const realCreatures = sortedNames(buckets.creatures);
  const changelingNames = sortedNames(changelings);
  return {
    type,
    requested_type: resolved.requested,
    renamed_from: resolved.alias?.kind === 'renamed' ? resolved.alias.from : null,
    alias: resolved.alias,
    status: realCreatures.length ? 'ok' : 'empty',
    colors,
    pool: poolQuantities != null,
    counts: {
      // counts.creatures includes changelings; real_creatures splits them out.
      creatures: realCreatures.length + changelingNames.length,
      real_creatures: realCreatures.length,
      lords: buckets.lords.size,
      type_matters: buckets.type_matters.size,
      commanders: buckets.commanders.size,
      changelings: changelingNames.length,
    },
    cards: {
      // Real names lead; the changelings tail keeps the old all-creatures list.
      creatures: [...realCreatures, ...changelingNames],
      real_creatures: realCreatures,
      lords: sortedNames(buckets.lords),
      type_matters: sortedNames(buckets.type_matters),
      commanders: sortedNames(buckets.commanders),
    },
    changelings: { count: changelingNames.length, cards: changelingNames },
    excluded,
  };
}

// The per-card seed rules for one theme, shared by plan suggest and the deck check. `type` resolves a creature
// type name; `text` is a concept (or literal wording). supportCards/supportUnknown prove alternate-win resources.
export function seedClassifier({ kind, name, supportCards, supportUnknown = false, guessed = false }) {
  const concept = kind === 'text' ? (guessed ? guessedTextThemeConcept(name) : textThemeConcept(name)) : null;
  const conceptRules = conceptRulesFor(concept, guessed);
  const pattern = kind === 'type' ? typeMatcher(name) : textThemePattern(name);
  return {
    concept,
    classify(card, reviewedRoles = null) {
      const text = String(card?.oracle_text ?? '');
      const conceptSource = concept ? conceptMatchText(card, concept, guessed) : text;
      const literalMatch = pattern.test(conceptRules?.namedOnly ? conceptSource : text);
      // Fetchlands and shocklands pay life to fix mana; they are not the
      // self-life-loss theme, which is about paying life for value.
      const paysLifeLand = concept === 'self-life-loss'
        && /\bLand\b/i.test(String(card?.type_line ?? ''))
        && /\bpay (?:\d+|x|\w+) life\b/i.test(conceptSource);
      const realBounceProducer = concept !== 'bounce' || bounceProducerIsReal(conceptSource);
      const realBlinkProducer = concept !== 'blink' || blinkProducerIsReal(conceptSource);
      const realBlinkPayoff = concept !== 'blink' || blinkPayoffIsReal(conceptSource);
      const conceptRoleProducer = conceptRules?.roles?.some((role) => typeof ROLE_PATTERNS[role] === 'function' && ROLE_PATTERNS[role](card)) ?? false;
      const conceptProducer = !paysLifeLand && realBounceProducer && realBlinkProducer
        && ((conceptRules?.producerTypes?.test(String(card?.type_line ?? '')) ?? false)
          || (conceptRules?.producers?.some((rule) => rule.test(conceptSource)) ?? false)
          || conceptRoleProducer);
      const conceptPayoff = realBlinkPayoff
        && (conceptRules?.payoffs?.some((rule) => rule.test(conceptSource)) ?? false);
      const lifelinkOnly = concept === 'lifegain'
        && conceptRules.lifelinkOnly.test(conceptSource)
        && !conceptRules.producers.some((rule) => rule.test(conceptSource));
      const conceptEnabler = conceptRules?.enabler?.(card) ?? false;
      const themeMatch = kind === 'type'
        ? literalMatch || everyCreatureType(card) || hasCreatureType(card, name)
        : literalMatch || conceptEnabler;
      const producer = isProducer(card, { kind, type: name, pattern, concept: conceptRules != null, conceptProducer });
      const lord = kind === 'type' && isLord(card, name, pattern);
      const payoff = isPayoff(card, { kind, type: name, pattern, concept: conceptRules != null, conceptPayoff }) || lord;
      const wincon = isWincon(card);
      // A theme win names the theme (or is one of its payoffs). Any other alternate
      // win is offered only when the searched pool can supply its named resource.
      const themeWincon = wincon && (kind === 'type' ? themeMatch : literalMatch || conceptProducer || conceptPayoff);
      const winconSupport = wincon && !themeWincon ? alternateWinconSupport(card, supportCards, supportUnknown) : null;
      const offeredWincon = themeWincon || winconSupport?.supported === true;
      const enabler = themeMatch && !producer && !payoff && !offeredWincon;
      const roles = [];
      if (producer) roles.push('producer');
      if (payoff) roles.push('payoff');
      if (lord) roles.push('lord');
      if (enabler) roles.push('enabler');
      if (offeredWincon) roles.push('wincon');
      const built = candidate(card, themeMatch, roles, offeredWincon ? winconSupport : null, reviewedRoles);
      if (conceptRules) {
        const conceptWincon = wincon && (conceptProducer || conceptPayoff
          || (winconSupport?.supported === true && ALTERNATE_WIN_THEMES.get(winconSupport.resource) === concept));
        Object.defineProperty(built, 'concept_enabler', { value: conceptEnabler });
        Object.defineProperty(built, 'concept_wincon', { value: conceptWincon });
      }
      return { literalMatch, lifelinkOnly, candidate: built };
    },
  };
}

// #1956: guessed concept seeds include what the concept makes or rewards
// (producers, payoffs, wincons) plus an explicit enabler predicate when the
// concept defines one; literal-only enablers stay out of a guessed seed.
export function conceptSeedMatchNames(report) {
  if (!report?.concept) return [];
  const explicitEnabler = conceptRulesFor(report.concept, true)?.enabler != null;
  return Object.values(report.buckets).flat()
    .filter((entry) => entry.theme_match
      || entry.roles.includes('producer')
      || entry.roles.includes('payoff')
      || entry.concept_wincon === true
      || (explicitEnabler && entry.roles.includes('enabler')))
    .map((entry) => normalizeName(entry.name));
}

export function requestedConceptMatchNames(report) {
  if (!report?.concept) return [];
  const explicitEnabler = conceptRulesFor(report.concept, false)?.enabler != null;
  return Object.values(report.buckets).flat()
    .filter((entry) => entry.roles.includes('producer')
      || entry.roles.includes('payoff')
      || entry.concept_wincon === true
      || (explicitEnabler && entry.roles.includes('enabler') && entry.concept_enabler === true))
    .map((entry) => normalizeName(entry.name));
}

export function suggestThemePlan(cards, { theme, colors = null, source = null, sourceKind = null, poolQuantities = null, deck = null, reviewedRoles = null, guessed = false } = {}) {
  const asked = String(theme ?? '').trim();
  if (!asked) throw new Error('plan suggest needs --theme <type|text>');
  let type = null;
  try {
    type = resolveTribeType(cards, asked);
  } catch {
    type = null;
  }
  const kind = type ? 'type' : 'text';
  const name = type ?? asked;
  const { entries, excluded } = searchCards(cards, { colors, legal: true, poolQuantities });
  const poolCards = entries.map((entry) => entry.card);
  // A deck source proves support with its own cards, not the whole legal pool.
  const supportCards = deck ? [...deck.commanders, ...deck.main].map(({ card }) => card) : poolCards;
  const supportUnknown = deck ? (deck.unknown?.length ?? 0) > 0 : false;
  const classifier = seedClassifier({ kind, name, supportCards, supportUnknown, guessed });
  const concept = classifier.concept;
  const conceptRules = conceptRulesFor(concept, guessed);
  const all = new Map();
  const lifelinkOnlyCards = new Map();
  let literalMatched = false;
  for (const { card } of entries) {
    const key = normalizeName(card.name);
    const seen = classifier.classify(card, reviewedRoles?.(card, kind === 'type' ? `type:${name}` : concept) ?? null);
    if (seen.literalMatch) literalMatched = true;
    if (seen.lifelinkOnly) lifelinkOnlyCards.set(key, card);
    all.set(key, seen.candidate);
  }
  const deckKeys = deck ? new Set([...deck.commanders, ...deck.main].map(({ card }) => normalizeName(card.name))) : null;
  const emptyBuckets = () => Object.fromEntries(['producers', 'payoffs', 'enablers', 'wincons'].map((bucket) => [bucket, new Map()]));
  const buckets = emptyBuckets();
  const outside = emptyBuckets();
  const lords = new Map();
  const outsideLords = new Map();
  const outsideKeys = new Set();
  let deckCards = 0;
  for (const [key, entry] of all) {
    const inDeck = deckKeys == null || deckKeys.has(key);
    if (inDeck) deckCards += 1;
    const target = inDeck ? buckets : outside;
    const bucket = draftBucket(entry.roles);
    if (bucket) target[bucket].set(key, entry);
    if (entry.roles.includes('lord')) (inDeck ? lords : outsideLords).set(key, entry);
    if (!inDeck && (bucket || entry.roles.includes('lord'))) outsideKeys.add(key);
  }
  // A type theme is always checked by type; a text theme is known when it names
  // a concept or when at least one card carries the literal phrase. Otherwise a
  // 0/0 result would read as checked when nothing was.
  const conceptKnown = kind === 'type' || concept != null || literalMatched;
  const counts = Object.fromEntries(Object.entries(buckets).map(([bucket, map]) => [bucket, map.size]));
  counts.lords = lords.size;
  if (concept === 'lifegain') counts.lifelink_only = lifelinkOnlyCards.size;
  const candidateCounts = Object.fromEntries(Object.entries(outside).map(([bucket, map]) => [bucket, map.size]));
  candidateCounts.lords = outsideLords.size;
  const ratio = themePlanRatio(counts.producers, counts.payoffs);
  const payoffSample = concept != null && PAYOFF_SAMPLE_CONCEPTS.has(concept) ? payoffRuleSample(cards, concept, guessed) : null;
  // #686: a one-card sample cannot support the ratio's pass/fail wording.
  const ratioStatus = payoffSample != null && (payoffSample.status === 'unknown' || payoffSample.n < MIN_PRECISION_SAMPLE)
    ? 'unknown'
    : ratio.status;
  const winconsStatus = counts.wincons === 0 ? 'none found' : counts.wincons >= 2 && counts.wincons <= 4 ? 'ok' : 'check';
  const draft = {
    theme: name,
    label: 'seed',
    seed: true,
    note: 'Seed candidates from card text and creature types, one bucket per card (wincon, payoff, producer, enabler). Review every bucket before trusting the counts.',
    producers: sortedNames(buckets.producers),
    payoffs: sortedNames(buckets.payoffs),
    enablers: sortedNames(buckets.enablers),
    wincons: sortedNames(buckets.wincons),
    counts: {
      producers: counts.producers,
      payoffs: counts.payoffs,
      enablers: counts.enablers,
      wincons: counts.wincons,
    },
    ratio: ratio.ratio,
    ratio_status: ratioStatus,
  };
  return {
    schema: 'ThemePlanSuggest',
    label: 'seed',
    seed: true,
    theme: name,
    theme_kind: kind,
    concept,
    playbook: kind === 'type' ? `type:${name}` : concept && !conceptRules?.namedOnly ? concept : null,
    concept_known: conceptKnown,
    concept_status: conceptKnown ? 'known' : 'no concept known',
    source,
    source_kind: sourceKind ?? null,
    colors,
    legal_candidates: entries.length,
    deck_cards: deckKeys ? deckCards : null,
    outside_candidates: outsideKeys.size,
    excluded,
    counts,
    candidate_counts: candidateCounts,
    ratio: ratio.ratio,
    ratio_status: ratioStatus,
    payoff_sample: payoffSample,
    wincons_status: winconsStatus,
    lords: [...lords.values()].sort(compareCandidates),
    buckets: Object.fromEntries(Object.entries(buckets).map(([bucket, map]) => [bucket, [...map.values()].sort(compareCandidates)])),
    candidates: {
      ...Object.fromEntries(Object.entries(outside).map(([bucket, map]) => [bucket, [...map.values()].sort(compareCandidates)])),
      lords: [...outsideLords.values()].sort(compareCandidates),
    },
    draft,
  };
}

function supportSummary(support) {
  const parts = [`${support.count ?? 'unknown'}/${support.required} ${support.resource}`];
  if (support.sources?.length) parts.push(`sources: ${support.sources.join(', ')}${support.sources_truncated ? ', ...' : ''}`);
  if (support.unsupported?.length) parts.push(`unsupported: ${support.unsupported.join(', ')}`);
  if (support.rule) parts.push(`rule: ${support.rule}`);
  return parts.join('; ');
}

function candidateLine(entry) {
  const support = entry.wincon_support ? ` | support: ${supportSummary(entry.wincon_support)}` : '';
  const reviewed = entry.reviewed ? ` | reviewed: ${entry.reviewed.join(', ') || 'none'}` : '';
  return `    ${entry.name} | ${entry.mana_cost ?? 'unknown'} | ${entry.type_line ?? 'unknown type'}${support}${reviewed}`;
}

export function formatPlanSuggest(report) {
  const lines = [
    `Theme: ${report.theme} (${report.theme_kind === 'type' ? 'creature type' : 'text'}; candidates are seeds, not reviewed)`,
  ];
  if (report.concept) lines.push(`Concept: ${report.concept}`);
  if (report.source) lines.push(`Source: ${report.source}`);
  lines.push(`Legal cards searched: ${report.legal_candidates}${report.colors ? ` within ${report.colors}` : ''}`);
  if (report.pool_unmatched) lines.push(`Pool has ${report.pool_unmatched} unresolved name(s).`);
  if (report.source_kind === 'deck') lines.push(`Deck cards in the plan: ${report.deck_cards}`);
  if (report.concept_known === false) {
    lines.push(`no concept known for "${report.theme}"; no producers or payoffs were checked.`);
    return lines.join('\n');
  }
  for (const [bucket, label] of [['producers', 'producers'], ['payoffs', 'payoffs'], ['enablers', 'enablers'], ['wincons', 'wincons']]) {
    const shown = report.buckets[bucket];
    lines.push(`  ${label}: ${report.counts[bucket]}${shown.length > DISPLAY_LIMIT ? ` (showing ${DISPLAY_LIMIT})` : ''}`);
    for (const entry of shown.slice(0, DISPLAY_LIMIT)) lines.push(candidateLine(entry));
  }
  if (report.concept === 'lifegain') lines.push(`  lifelink-only: ${report.counts.lifelink_only ?? 'unknown'}, not counted toward the ratio`);
  lines.push(`  lords: ${report.counts.lords}${report.lords.length > DISPLAY_LIMIT ? ` (showing ${DISPLAY_LIMIT})` : ''}`);
  for (const entry of report.lords.slice(0, DISPLAY_LIMIT)) lines.push(candidateLine(entry));
  if (report.payoff_sample) {
    const sample = report.payoff_sample;
    lines.push(`  payoff sample: n=${sample.n} ${sample.scope}; ${sample.note}; payoffs stay suggestions`);
  }
  const sampleBasis = report.payoff_sample && report.payoff_sample.n < MIN_PRECISION_SAMPLE
    ? `; payoff sample n=${report.payoff_sample.n}, so no ratio pass/fail claim`
    : '';
  lines.push(`Producers per payoff: ${report.ratio == null ? 'unknown (no payoffs)' : report.ratio.toFixed(2)} (${report.ratio_status}${sampleBasis}; aim for about 1.5)`);
  lines.push(report.counts.wincons === 0
    ? 'Ways to win: none found'
    : `Ways to win: ${report.counts.wincons} (${report.wincons_status}; aim for 2-4)`);
  if (report.source_kind === 'deck') {
    lines.push(`Outside candidates: ${report.outside_candidates} legal cards not in the deck`);
    for (const [bucket, label] of [['producers', 'producers'], ['payoffs', 'payoffs'], ['enablers', 'enablers'], ['wincons', 'wincons']]) {
      const shown = report.candidates[bucket];
      if (!report.candidate_counts[bucket]) continue;
      lines.push(`  ${label}: ${report.candidate_counts[bucket]}${shown.length > DISPLAY_LIMIT ? ` (showing ${DISPLAY_LIMIT})` : ''}`);
      for (const entry of shown.slice(0, DISPLAY_LIMIT)) lines.push(candidateLine(entry));
    }
    if (report.candidate_counts.lords) lines.push(`  lords: ${report.candidate_counts.lords}`);
  }
  if (report.draftFile) lines.push(`Wrote plan: ${report.draftFile} (names playbook ${report.playbook})`);
  return lines.join('\n');
}

export function formatTribeDepth(report) {
  const changelings = report.changelings?.count ?? 0;
  const real = report.counts.real_creatures ?? report.counts.creatures - changelings;
  const plural = [...typeForms(report.type)].at(-1);
  const realLabel = `${real} real ${real === 1 ? report.type : plural}`;
  const lines = [
    `Creature type: ${report.type}${report.colors ? ` within ${report.colors}` : ''} (seeds from type lines and text, not reviewed)`,
  ];
  const aliasNote = describeTypeAlias(report.alias, report.type);
  if (aliasNote) lines.push(aliasNote);
  lines.push(`Legal creatures: ${report.counts.creatures} (${realLabel} + ${changelings} changeling${changelings === 1 ? '' : 's'}; total includes changelings)`);
  const creatureNames = report.cards.real_creatures ?? report.cards.creatures;
  if (real > 0) {
    lines.push(`Real ${real === 1 ? report.type : plural}: ${real}`);
    for (const name of creatureNames.slice(0, DISPLAY_LIMIT)) lines.push(`  ${name}`);
    if (creatureNames.length > DISPLAY_LIMIT) lines.push(`  +${creatureNames.length - DISPLAY_LIMIT} more`);
  } else if (report.colors || report.pool) {
    lines.push(`No legal real ${plural} match these filters${changelings ? `; only ${changelings} every-creature-type card${changelings === 1 ? '' : 's'}` : ''}. Widen --ci or the pool, or check the type spelling.`);
  } else {
    lines.push(`No legal real ${plural}: no matching card has the type on its type line${changelings ? `, only ${changelings} every-creature-type card${changelings === 1 ? '' : 's'}` : ''}. This is not a usable deck type.`);
  }
  if (changelings) {
    lines.push(`Changelings counted: ${changelings} (not real ${plural}; listed separately)`);
    for (const name of report.changelings.cards.slice(0, DISPLAY_LIMIT)) lines.push(`  ${name}`);
    if (report.changelings.cards.length > DISPLAY_LIMIT) lines.push(`  +${report.changelings.cards.length - DISPLAY_LIMIT} more`);
  }
  for (const [key, label] of [['lords', 'Lords'], ['type_matters', 'Type-matters cards'], ['commanders', 'Legal commanders']]) {
    const names = report.cards[key];
    lines.push(`${label}: ${report.counts[key]}`);
    for (const name of names.slice(0, DISPLAY_LIMIT)) lines.push(`  ${name}`);
    if (names.length > DISPLAY_LIMIT) lines.push(`  +${names.length - DISPLAY_LIMIT} more`);
  }
  if (report.pool_unmatched) lines.push(`Pool has ${report.pool_unmatched} unresolved name(s).`);
  return lines.join('\n');
}

// #555: a plan is reviewed only with the same signature a role review uses.
// The old `seed` flag is draft metadata, never a review marker.
export function planReviewed(plan) {
  const reviewer = String(plan?.reviewer ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(plan?.date ?? ''));
  if (!reviewer || !match) return false;
  const date = new Date(`${match[0]}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === match[0];
}

// #359: decides whether a plan's wincons may label the report's setup/access line.
// `checked` is checkThemePlan's result. Only a signed plan whose flagged cards all have a current playbook entry counts.
// Access or casting is never a win; a withheld result says why and attributes nothing.
export function winconSetupAttribution(checked) {
  const withheld = (reason) => ({ status: 'withheld', cards: [], reason: `win-condition setup not attributed: ${reason}` });
  if (!checked) return withheld('no theme plan');
  if (!checked.signed) return withheld('the plan is unsigned (run plan sign <deck> --reviewer <name>)');
  if (checked.needs_review.length) return withheld(`${checked.needs_review.length} flagged card(s) have no current playbook entry: ${checked.needs_review.map((entry) => entry.name).join(', ')}`);
  if (!checked.buckets.wincons.cards.length) return withheld('the playbooks list no win conditions');
  return { status: 'attributed', cards: checked.buckets.wincons.cards, reason: null };
}

export function planDraftPath(deckFile) {
  return path.join(path.dirname(deckFile), `${path.basename(deckFile, path.extname(deckFile))}.plan.json`);
}

export async function writePlanDraft(deckFile, draft) {
  const target = planDraftPath(deckFile);
  try {
    await writeFile(target, `${JSON.stringify(draft, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`refusing to overwrite ${target}; edit it or move it first`);
    throw error;
  }
  return target;
}

