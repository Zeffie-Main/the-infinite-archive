import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { infoOf, landSources, resolveRestrictedSource, payCost, parseManaCost, simulateDeck } from '../lib/sim.mjs';
import { fixtureCards, makeDeck } from '../test-support/helpers.mjs';
const facts = JSON.parse(readFileSync(new URL('./fixtures/sim-conditional-lands.json', import.meta.url)));
const card = name => facts.find(c => c.name === name);
const spell = type_line => ({ type_line });
const source = (name, battlefield = [], chosen = 'Dragon', permanents = []) => landSources(card(name), battlefield, chosen, permanents)[0];
const colours = (s, target) => resolveRestrictedSource(s, target).colours;
const land = (type_line, produced_mana, oracle_text) => ({ type_line, produced_mana, oracle_text, cmc: 0 });
const island = land('Basic Land — Island', ['U'], '{T}: Add {U}.');
const gate = land('Land — Gate', ['R'], '{T}: Add {R}.');

test('reviewed restricted mana checks spell type, subtype and chosen type', () => {
  const cases = [
    ['Ancient Ziggurat','Creature — Human','Sorcery'], ['Abundant Countryside','Creature — Human','Artifact'],
    ['Secluded Courtyard','Creature — Dragon','Creature — Human'], ['Unclaimed Territory','Creature — Dragon','Creature — Human'],
    ['Primal Beyond','Creature — Elemental','Creature — Human'], ['Haven of the Spirit Dragon','Creature — Dragon','Kindred Sorcery — Dragon'],
    ['Plaza of Heroes','Legendary Sorcery','Sorcery'], ['Avengers Tower','Creature — Hero','Creature — Human'],
    ['Villainous Hideout','Creature — Villain','Creature — Human'], ['Turtle Lair','Creature — Ninja','Creature — Human'],
    ['Gallifrey Council Chamber','Creature — Time Lord','Creature — Human'],
  ];
  for (const [name, yes, no] of cases) {
    assert.ok(colours(source(name), spell(yes)).includes('U'), name);
    assert.ok(!colours(source(name), spell(no)).includes('U'), name);
    assert.ok(!colours(source(name), null).includes('U'), name);
  }
  assert.ok(colours(source('Turtle Lair'), spell('Creature — Turtle')).includes('U'));
  assert.ok(colours(source('Gallifrey Council Chamber'), spell('Creature — Alien')).includes('U'));
  assert.ok(!colours(source('Secluded Courtyard', [], null), spell('Creature — Dragon')).includes('U'));
});

test('battlefield-dependent mana observes lands and legendary permanents, including empty cases', () => {
  for (const name of ['Reflecting Pool','Cactus Preserve']) {
    assert.deepEqual(colours(source(name), null), []);
    assert.deepEqual(colours(source(name,[{card:island}]), null), ['U']);
  }
  for (const name of ['Gond Gate','Plaza of Harmony']) {
    assert.deepEqual(colours(source(name,[{card:island}]), null), ['C']);
    assert.ok(colours(source(name,[{card:gate}]), null).includes('R'));
  }
  assert.deepEqual(colours(source('Plaza of Heroes'), spell('Sorcery')), ['C']);
  assert.ok(colours(source('Plaza of Heroes', [], null, [{card:{type_line:'Legendary Creature',colors:['U']}}]), spell('Sorcery')).includes('U'));
  const tree=card('The World Tree');
  const five=[{card:tree},...Array.from({length:4},()=>({card:island}))];
  const six=[...five,{card:island}];
  assert.deepEqual(colours(landSources(island,five)[0], null), ['U']);
  assert.ok(colours(landSources(island,six)[0], null).includes('R'));
});

test('payment uses unconditional sources first and retains an unusable source for a later spell', () => {
  const conditional=source('Ancient Ziggurat');
  const plain={colours:['W']};
  const remainder=payCost([conditional,plain],parseManaCost('{W}'),spell('Creature — Human'));
  assert.equal(remainder.length,1); assert.equal(remainder[0].restrictedLand,'Ancient Ziggurat');
  assert.equal(payCost([conditional],parseManaCost('{1}'),spell('Sorcery')),null);
  const after=payCost([conditional,plain],parseManaCost('{W}'),spell('Sorcery'));
  assert.ok(payCost(after,parseManaCost('{U}'),spell('Creature — Human')));
});

test('unknown and changed facts retain previous source behavior', () => {
  const altered={...card('Ancient Ziggurat'),oracle_text:card('Ancient Ziggurat').oracle_text+' '};
  assert.equal(infoOf(altered).restrictedLand,null);
  assert.equal(infoOf({...card('Reflecting Pool'),oracle_id:'unknown'}).dependentLand,null);
});

test('unaffected deck produces pinned deterministic output', async () => {
  const cards=await fixtureCards();
  const deck=makeDeck(cards,{commanders:['Giada, Font of Hope'],main:[['Plains',36],'Sol Ring','Arcane Signet','Swords to Plowshares','Wrath of God','Serra Ascendant']});
  const { speedUnknownCards, ...result }=simulateDeck(deck,{games:60,seed:7,cardCastability:true,perGame:true}); // #1677 added only the land policy description to this fixture
  const json=JSON.stringify(result);
  assert.equal(createHash('sha256').update(json).digest('hex'),'c17d5ecdeb36631688fc17a4f765176827e330c5904a4ea1602b24b65be7d47e');
});

test('simulation uses restricted mana for commander and castability only when legal', () => {
  const ziggurat=card('Ancient Ziggurat');
  const commander={name:'Test',type_line:'Legendary Creature — Human',mana_cost:'{U}',cmc:1,oracle_text:'',colors:['U']};
  const run=target => { const main=[{card:ziggurat,quantity:20}]; return simulateDeck({commanders:[{card:target,quantity:1}],main,entries:main,unknown:[]},{games:1,seed:1,turns:2,cardCastability:true}); };
  const yes=run(commander), no=run({...commander,type_line:'Legendary Artifact'});
  assert.equal(yes.commanderCast.neverCastRate,0);
  assert.equal(no.commanderCast.neverCastRate,1);
  assert.ok(yes.approximations.some(line=>line.includes('Ancient Ziggurat')));
  assert.equal(yes.cardCastability.cards.find(row=>row.section==='commander').byTurn[1].payable.count,1);
  assert.equal(no.cardCastability.cards.find(row=>row.section==='commander').byTurn[1].payable.count,0);
});

test('Tainted lands require an actual Swamp subtype, including a typed nonbasic', () => {
  const swamp=land('Land — Swamp', ['B'], '{T}: Add {B}.');
  const fake=land('Land', ['B'], '{T}: Add {B}.');
  for(const name of ['Tainted Wood','Tainted Field','Tainted Peak','Tainted Isle']) {
    assert.deepEqual(colours(source(name,[]),null),['C']);
    assert.deepEqual(colours(source(name,[{card:fake}]),null),['C']);
    assert.ok(colours(source(name,[{card:swamp}]),null).includes('B'));
  }
  assert.ok(colours(source('Reflecting Pool',[{card:card('Tainted Isle')},{card:swamp}]),null).includes('U'));
});

test('a lone Reflecting Pool produces no available mana', () => {
  const main=[{card:card('Reflecting Pool'),quantity:20}];
  const report=simulateDeck({commanders:[],main,entries:main,unknown:[]},{games:1,seed:1,turns:1});
  assert.equal(report.manaAvailable[1].median,0);
});

test('a land with only restricted mana adds nothing and is reported with its own reason', () => {
  const restricted={...land('Land',['B'],'{T}: Add {B}. Spend this mana only to cast spells with mana value 3 or greater.'),name:'Limited Land'};
  const instant={name:'Cheap Instant',type_line:'Instant',mana_cost:'{1}',cmc:1,oracle_text:''};
  const main=[{card:restricted,quantity:20},{card:instant,quantity:80}];
  const report=simulateDeck({commanders:[],main,entries:main,unknown:[]},{games:5,seed:1,turns:2,cardCastability:true});
  assert.equal(report.cardCastability.cards.find(row=>row.name===instant.name).byTurn[2].cast.count,0);
  assert.deepEqual(report.unknownCards,[{name:restricted.name,quantity:20,reason:'land whose mana has a spending limit the simulator does not model'}]);
});

test('a land with a free and a restricted mana line still pays generic and is not listed', () => {
  const mixed={...land('Land',[],'{T}: Add {C}.\n{T}: Add one mana of any color. Spend this mana only to cast spells with mana value 3 or greater.'),name:'Mixed Land'};
  const instant={name:'Cheap Instant',type_line:'Instant',mana_cost:'{1}',cmc:1,oracle_text:''};
  assert.ok(payCost(landSources(mixed),parseManaCost('{1}')));
  const main=[{card:mixed,quantity:20},{card:instant,quantity:80}];
  const report=simulateDeck({commanders:[],main,entries:main,unknown:[]},{games:5,seed:1,turns:2,keepRule:()=>true,cardCastability:true});
  assert.ok(report.cardCastability.cards.find(row=>row.name===instant.name).byTurn[2].cast.count>0);
  assert.ok(!report.unknownCards.some(entry=>entry.name===mixed.name));
});

test('a land with a free green line and a restricted black line still gives green', () => {
  const green={...land('Land',['G','B'],'{T}: Add {G}.\n{T}: Add {B}. Spend this mana only to cast spells with mana value 3 or greater.'),name:'Green Land'};
  assert.deepEqual(infoOf(green).produced,['G']);
  assert.deepEqual(colours(landSources(green)[0],null),['G']);
  assert.ok(payCost(landSources(green),parseManaCost('{G}')));
});

test('an Exotic Orchard-style land still pays generic mana', () => {
  const orchard={...land('Land',['W','U','B','R','G'],'{T}: Add one mana of any color that a land an opponent controls could produce.'),name:'Orchard-Style Land'};
  assert.deepEqual(infoOf(orchard).produced,['generic']);
  assert.ok(payCost(landSources(orchard),parseManaCost('{1}')));
  assert.equal(payCost(landSources(orchard),parseManaCost('{U}')),null);
});
