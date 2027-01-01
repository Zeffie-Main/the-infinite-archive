// #2079: when a commander has no reference decks of its own, decks led by a
// commander with similar rules text are the closest evidence available.
import { isLand } from './util.mjs';

const MODELS = new WeakMap();

const STOP_WORDS = new Set(
  'the a an of to and or you your it its this that is are be may if at on in for with from as each any then when whenever card cards creature creatures legendary until end turn control'.split(' '),
);

const MIN_DOCUMENT_FREQUENCY = 5;
const MIN_IDF = 1.5;

function cardText(card) {
  const faceTexts = (card.faces ?? []).flatMap((face) => [face.type_line ?? '', face.oracle_text ?? '']);
  return [card.type_line ?? '', card.oracle_text ?? '', ...faceTexts]
    .join(' ')
    .replaceAll(card.name, ' ')
    .replaceAll(card.name.split(',')[0], ' ')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ');
}

function tokenize(text) {
  const words = text.match(/[a-z]+|[+-]\d\/[+-]\d/g)?.filter((word) => word.length > 2 || word[0] === '+') ?? [];
  const unigrams = words.filter((word) => !STOP_WORDS.has(word));
  const bigrams = words.slice(1).map((word, index) => `${words[index]}_${word}`);
  return new Set([...unigrams, ...bigrams]);
}

function cosine(first, second) {
  let a = first;
  let b = second;
  if (a.size > b.size) [a, b] = [b, a];
  let total = 0;
  for (const [token, weight] of a) {
    const otherWeight = b.get(token);
    if (otherWeight) total += weight * otherWeight;
  }
  return total;
}

function buildModel(cards) {
  const pool = cards.filter(
    (card) => !isLand(card) && (card.legalities?.commander === 'legal' || !card.legalities),
  );
  const documentTokens = pool.map((card) => tokenize(cardText(card)));
  const documentFrequency = new Map();
  for (const tokens of documentTokens) {
    for (const token of tokens) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const idf = (token) => Math.log(pool.length / (1 + (documentFrequency.get(token) ?? 0)));
  const vector = (tokens) => {
    const weights = new Map();
    let squaredLength = 0;
    for (const token of tokens) {
      const weight = idf(token);
      if (weight > MIN_IDF && (documentFrequency.get(token) ?? 0) >= MIN_DOCUMENT_FREQUENCY) {
        weights.set(token, weight);
        squaredLength += weight * weight;
      }
    }
    const length = Math.sqrt(squaredLength) || 1;
    for (const [token, weight] of weights) weights.set(token, weight / length);
    return weights;
  };
  const vectorsByText = new Map();
  const vectorForText = (text) => {
    let cached = vectorsByText.get(text);
    if (!cached) {
      cached = vector(tokenize(text));
      vectorsByText.set(text, cached);
    }
    return cached;
  };
  return { vectorForText };
}

function modelFor(cards) {
  let model = MODELS.get(cards);
  if (!model) {
    model = buildModel(cards);
    MODELS.set(cards, model);
  }
  return model;
}

export function textSimilarity(cards) {
  const { vectorForText } = modelFor(cards);
  const rawText = (cardList) => (cardList ?? []).filter(Boolean).map(cardText).join(' ');
  return (cardsA, cardsB) => cosine(vectorForText(rawText(cardsA)), vectorForText(rawText(cardsB)));
}
