import { readFileSync } from 'node:fs';
import { cardFactsHash } from './card-properties.mjs';

export const EFFECT_SCHEMA_VERSION = 1;
export const EFFECT_RULE_VERSION = 'bounded-effects-1';
export const EFFECT_HOOKS = Object.freeze(['leaves-play', 'unblocked-attacker', 'creature-type', 'treasure']);
export const REVIEWED_EFFECTS_FILE = new URL('./reviewed-effects.json', import.meta.url);
const ROLES = ['ramp', 'draw', 'removal', 'wipes', 'producer', 'payoff', 'enabler', 'wincon'];
const KINDS = ['triggered', 'activated', 'static', 'spell', 'keyword', 'characteristic'];
const OUTPUTS = ['token', 'card', 'mana', 'life', 'movement', 'modifier', 'other'];
const VALUES = {
  'leaves-play': ['bounce-creature', 'death-creature', 'any-creature'],
  'unblocked-attacker': ['grant', 'self', 'needs-self'],
  treasure: ['available', 'sacrificed'],
};
const fail = message => { throw new Error(`invalid card effects: ${message}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
function keys(value, allowed, where) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || allowed.some(key => !(key in value))) fail(where);
}
function strings(value, where, allowed) {
  if (!Array.isArray(value) || value.some(item => !text(item) || (allowed && !allowed.includes(item))) || new Set(value).size !== value.length) fail(where);
}
function date(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
function span(value, where) {
  keys(value, ['start', 'end', 'text'], where);
  if (!integer(value.start) || !integer(value.end) || !text(value.text) || value.end <= value.start || value.text.length !== value.end - value.start) fail(where);
}
function hooks(value, direction) {
  if (!Array.isArray(value)) fail('hooks must be arrays');
  const seen = new Set();
  for (const hook of value) {
    keys(hook, ['kind', 'value'], 'hook fields');
    if (!EFFECT_HOOKS.includes(hook.kind) || !text(hook.value)) fail('unknown hook');
    if (hook.kind === 'creature-type') {
      if (!/^[A-Z][A-Za-z -]{0,39}$/.test(hook.value)) fail('creature type');
    } else if (!VALUES[hook.kind].includes(hook.value)) fail('hook value');
    if (hook.kind === 'unblocked-attacker' && ((direction === 'produces') === (hook.value === 'needs-self'))) fail('hook direction');
    if (hook.kind === 'leaves-play' && direction === 'produces' && hook.value === 'any-creature') fail('hook direction');
    if (hook.kind === 'treasure' && ((direction === 'produces') !== (hook.value === 'available'))) fail('hook direction');
    const id = JSON.stringify(hook);
    if (seen.has(id)) fail('duplicate hook');
    seen.add(id);
  }
}

// Newline abilities, with modal bullets kept under their preceding ability header.
export function effectAbilities(oracleText) {
  if (typeof oracleText !== 'string') return [];
  const abilities = [];
  for (const match of oracleText.matchAll(/[^\n]+/g)) {
    if (match[0].startsWith('•') && abilities.length) {
      const previous = abilities.at(-1);
      previous.end = match.index + match[0].length;
      previous.text = oracleText.slice(previous.start, previous.end);
    } else abilities.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
  }
  return abilities;
}

export function loadReviewedEffects(file = REVIEWED_EFFECTS_FILE) {
  const document = JSON.parse(readFileSync(file, 'utf8'));
  validateEffectDocument(document);
  return document;
}

export function validateEffectDocument(document) {
  keys(document, ['schema_version', 'rule_version', 'reviewer', 'date', 'source', 'cards'], 'document fields');
  if (document.schema_version !== EFFECT_SCHEMA_VERSION || document.rule_version !== EFFECT_RULE_VERSION
    || typeof document.reviewer !== 'string' || typeof document.date !== 'string' || (document.date && !date(document.date))
    || !text(document.source) || !Array.isArray(document.cards)) fail('document version, signature or source');
  const ids = new Set(), names = new Set();
  for (const row of document.cards) {
    keys(row, ['oracle_id', 'name', 'facts', 'facts_hash', 'reviewed_hooks', 'coverage', 'effects'], 'card fields');
    if (!text(row.oracle_id) || !text(row.name) || ids.has(row.oracle_id) || names.has(row.name.toLowerCase())
      || typeof row.facts_hash !== 'string' || !/^[a-f\d]{64}$/.test(row.facts_hash)
      || !['partial', 'complete'].includes(row.coverage) || !Array.isArray(row.effects)) fail('card identity, hash or coverage');
    ids.add(row.oracle_id); names.add(row.name.toLowerCase());
    if (!object(row.facts) || row.facts.oracle_id !== row.oracle_id || row.facts.name !== row.name || cardFactsHash(row.facts) !== row.facts_hash) fail('snapshot facts hash');
    strings(row.reviewed_hooks, 'reviewed hooks', EFFECT_HOOKS);
    const effectIds = new Set();
    for (const effect of row.effects) {
      keys(effect, ['id', 'face', 'ability_index', 'mode_index', 'evidence', 'ability', 'choices', 'conditions', 'outputs', 'roles', 'produces', 'consumes', 'provenance', 'review_state', 'confidence'], 'effect fields');
      if (!text(effect.id) || effectIds.has(effect.id) || !(effect.face === null || integer(effect.face)) || !integer(effect.ability_index)
        || !(effect.mode_index === null || integer(effect.mode_index))) fail('effect identity');
      effectIds.add(effect.id);
      keys(effect.evidence, ['field', 'ability', 'clause'], 'evidence fields');
      if (!['oracle_text', 'type_line'].includes(effect.evidence.field)) fail('evidence field');
      span(effect.evidence.ability, 'ability span'); span(effect.evidence.clause, 'clause span');
      const { ability, clause } = effect.evidence;
      if (clause.start < ability.start || clause.end > ability.end || ability.text.slice(clause.start - ability.start, clause.end - ability.start) !== clause.text) fail('clause outside ability');
      keys(effect.ability, ['kind', 'cost', 'timing'], 'ability fields');
      if (!KINDS.includes(effect.ability.kind) || ![effect.ability.cost, effect.ability.timing].every(x => x === null || text(x))) fail('ability kind, cost or timing');
      strings(effect.choices, 'choices'); strings(effect.conditions, 'conditions'); strings(effect.roles, 'roles', ROLES);
      if (!Array.isArray(effect.outputs)) fail('outputs');
      for (const output of effect.outputs) {
        // `token` and `count` are an optional reviewed pair on token outputs,
        // so older descriptive token rows remain valid but carry no quantity.
        const fields = output?.kind === 'token' ? ['kind', 'description', 'token', 'count'] : ['kind', 'description'];
        if (!object(output) || Object.keys(output).some(key => !fields.includes(key))) fail('output fields');
        if (!('kind' in output) || !('description' in output) || !OUTPUTS.includes(output.kind) || !text(output.description)) fail('output');
        if (output.kind === 'token') {
          const hasToken = 'token' in output, hasCount = 'count' in output;
          if (hasToken !== hasCount || (hasToken && (!text(output.token) || !positiveInteger(output.count)))) fail('token output needs token and count');
        }
      }
      hooks(effect.produces, 'produces'); hooks(effect.consumes, 'consumes');
      if ([...effect.produces, ...effect.consumes].some(hook => !row.reviewed_hooks.includes(hook.kind)) && effect.review_state === 'reviewed') fail('hook outside reviewed scope');
      keys(effect.provenance, ['source', 'rule_version', 'method'], 'provenance fields');
      if (!text(effect.provenance.source) || effect.provenance.rule_version !== EFFECT_RULE_VERSION
        || !['curated', 'parser'].includes(effect.provenance.method)
        || !['reviewed', 'seed'].includes(effect.review_state) || !['reviewed', 'unreviewed'].includes(effect.confidence)
        || (effect.review_state === 'reviewed' ? effect.provenance.method !== 'curated' || effect.confidence !== 'reviewed' : effect.confidence !== 'unreviewed')) fail('provenance or review state');
    }
  }
  return document;
}

function bindEvidence(card, effect) {
  // A multi-face card must name the face, never borrow aggregate text as a face.
  const hasFaces = Array.isArray(card.faces) && card.faces.length > 0;
  if (hasFaces ? effect.face === null || !card.faces[effect.face] : effect.face !== null) fail(`${card.name}: face`);
  const facts = hasFaces ? card.faces[effect.face] : card;
  const field = effect.evidence.field, source = facts[field];
  if (typeof source !== 'string') fail(`${card.name}: missing evidence facts`);
  const abilities = field === 'type_line' ? [{ start: 0, end: source.length, text: source }] : effectAbilities(source);
  const actual = abilities[effect.ability_index], expected = effect.evidence.ability;
  if (!actual || actual.start !== expected.start || actual.end !== expected.end || actual.text !== expected.text) fail(`${card.name}: fabricated ability evidence`);
  const clause = effect.evidence.clause;
  if (source.slice(clause.start, clause.end) !== clause.text) fail(`${card.name}: fabricated clause evidence`);
  if (field === 'type_line' && (effect.ability.kind !== 'characteristic' || effect.mode_index !== null)) fail('type line is a characteristic');
  if (effect.mode_index !== null) {
    const modes = [...actual.text.matchAll(/^•[^\n]*/gm)];
    const mode = modes[effect.mode_index];
    if (!mode || clause.start < actual.start + mode.index || clause.end > actual.start + mode.index + mode[0].length) fail(`${card.name}: fabricated mode evidence`);
  }
}

function checkCompleteCoverage(card, row) {
  if (row.coverage !== 'complete') return;
  if (row.reviewed_hooks.length !== EFFECT_HOOKS.length || row.effects.some(effect => effect.review_state !== 'reviewed')) fail('complete coverage needs all hooks and reviewed records');
  const faces = Array.isArray(card.faces) && card.faces.length ? card.faces.map((facts, face) => ({ facts, face })) : [{ facts: card, face: null }];
  for (const { facts, face } of faces) {
    // Even a negative review must anchor every ability and the characteristic line.
    for (const field of ['oracle_text', 'type_line']) {
      const abilities = field === 'type_line' ? [facts.type_line] : effectAbilities(facts.oracle_text);
      for (let index = 0; index < abilities.length; index++) {
        if (!row.effects.some(effect => effect.face === face && effect.evidence.field === field && effect.ability_index === index && effect.mode_index === null
          && effect.evidence.clause.start === effect.evidence.ability.start && effect.evidence.clause.end === effect.evidence.ability.end)) fail(`${card.name}: incomplete ability coverage`);
      }
    }
  }
}

// These exact clauses are suggestions only. No regex match earns reviewed coverage.
const SEEDS = [
  [/^Enchanted creature can't be blocked\.$/, 'static', [], [{ kind: 'unblocked-attacker', value: 'grant' }]],
  [/^Whenever this creature attacks and isn't blocked,/, 'triggered', [{ kind: 'unblocked-attacker', value: 'needs-self' }], []],
  [/^When this creature enters, return a permanent you control to its owner's hand\.$/, 'triggered', [], [{ kind: 'leaves-play', value: 'bounce-creature' }]],
  [/^Whenever you sacrifice a Treasure,/, 'triggered', [{ kind: 'treasure', value: 'sacrificed' }], []],
];
export function seedCardEffects(card) {
  const effects = [];
  const faces = Array.isArray(card.faces) && card.faces.length ? card.faces.map((facts, face) => ({ facts, face })) : [{ facts: card, face: null }];
  for (const { facts, face } of faces) for (const [ability_index, evidence] of effectAbilities(facts.oracle_text).entries()) {
    for (const [pattern, kind, consumes, produces] of SEEDS) {
      if (!pattern.test(evidence.text)) continue;
      effects.push({ id: `seed:${face ?? 'card'}:${ability_index}`, face, ability_index, mode_index: null,
        evidence: { field: 'oracle_text', ability: { ...evidence }, clause: { ...evidence } },
        ability: { kind, cost: null, timing: null }, choices: [], conditions: ['Unreviewed parser suggestion; requirements are not fully modeled.'], outputs: [], roles: [],
        produces: structuredClone(produces), consumes: structuredClone(consumes),
        provenance: { source: 'Scryfall Oracle text', rule_version: EFFECT_RULE_VERSION, method: 'parser' }, review_state: 'seed', confidence: 'unreviewed' });
    }
  }
  return effects;
}

export function compileCardEffects(cards, document = loadReviewedEffects()) {
  validateEffectDocument(document);
  const byId = new Map(document.cards.map(row => [row.oracle_id, row]));
  const signed = Boolean(document.reviewer.trim() && document.date);
  const seen = new Set();
  const result = cards.map(card => {
    if (!object(card) || !text(card.name) || !text(card.oracle_id) || seen.has(card.oracle_id)) fail('input cards must have unique Oracle identities');
    seen.add(card.oracle_id);
    const row = byId.get(card.oracle_id);
    const facts = Array.isArray(card.faces) && card.faces.length ? card.faces : [card];
    let status = !row ? 'missing' : row.facts_hash !== cardFactsHash(card) || row.name !== card.name ? 'stale'
      : facts.some(face => typeof face.oracle_text !== 'string' || typeof face.type_line !== 'string') ? 'unknown_facts'
      : !signed ? 'unsigned' : 'reviewed';
    if (row && !['stale', 'unknown_facts'].includes(status)) {
      for (const effect of row.effects) bindEvidence(card, effect);
      checkCompleteCoverage(card, row);
    }
    if (status === 'reviewed' && (row.coverage !== 'complete' || row.reviewed_hooks.length !== EFFECT_HOOKS.length || row.effects.some(effect => effect.review_state !== 'reviewed'))) status = 'partial';
    const trusted = ['reviewed', 'partial'].includes(status);
    return { oracle_id: card.oracle_id, name: card.name, facts_hash: cardFactsHash(card), status,
      coverage: trusted ? row.coverage : 'unknown', reviewed_hooks: trusted ? [...row.reviewed_hooks] : [],
      effects: trusted ? structuredClone(row.effects.filter(effect => effect.review_state === 'reviewed')) : [],
      seeds: seedCardEffects(card) };
  });
  return { schema_version: EFFECT_SCHEMA_VERSION, rule_version: EFFECT_RULE_VERSION, signed,
    reviewer: document.reviewer, date: document.date, source: document.source,
    complete: result.length > 0 && result.every(row => row.status === 'reviewed'), cards: result,
    extra: document.cards.filter(row => !seen.has(row.oracle_id)).map(row => row.name).sort() };
}

function matchHook(produced, consumed) {
  if (produced.kind !== consumed.kind) return null;
  if (produced.kind === 'leaves-play' && (consumed.value === 'any-creature' || produced.value === consumed.value)) return ['A creature you control must actually leave by the stated route.'];
  if (produced.kind === 'unblocked-attacker' && produced.value === 'grant' && consumed.value === 'needs-self') return ['Enchant the consuming creature; it must attack and remain unblocked.'];
  if (produced.kind === 'creature-type' && produced.value === consumed.value) return ['The produced creature must be under your control and meet the payoff restrictions.'];
  if (produced.kind === 'treasure' && produced.value === 'available' && consumed.value === 'sacrificed') return ['You must actually sacrifice the Treasure; creating it alone does not trigger this payoff.'];
  return null;
}

export function buildEffectGraph(cards, document = loadReviewedEffects()) {
  // Compile here rather than accepting caller-supplied trusted flags or stale compiled rows.
  const review = compileCardEffects(cards, document), nodes = [], edges = [];
  for (const card of review.cards) for (const effect of card.effects) nodes.push({
    id: `${card.oracle_id}:${effect.id}`, oracle_id: card.oracle_id, name: card.name, effect,
  });
  for (const from of nodes) for (const to of nodes) {
    if (from.id === to.id) continue;
    for (const produced of from.effect.produces) for (const consumed of to.effect.consumes) {
      const requirements = matchHook(produced, consumed);
      if (!requirements) continue;
      edges.push({ from: from.id, to: to.id, hook: produced.kind, produced: { ...produced }, consumed: { ...consumed },
        confidence: 'reviewed', conditions: [...new Set([...from.effect.conditions, ...to.effect.conditions, ...requirements])],
        evidence: { producer: structuredClone(from.effect.evidence), consumer: structuredClone(to.effect.evidence) } });
    }
  }
  return { ...review, nodes, edges, limits: [
    'Partial curated coverage of four hooks; a missing edge is unknown, not evidence that cards do not interact.',
    'Edges are conditional producer-to-consumer possibilities, not rules-engine results, loops or proof of a combo.',
    'No timing, targets, replacement effects, quantity, costs, controller changes or full game-state legality are solved.',
    'Parser seeds, unsigned reviews, stale facts and missing records never create graph edges.',
  ] };
}
