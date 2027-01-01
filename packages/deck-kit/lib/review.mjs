import { isLand, normalizeName } from './util.mjs';

// A role review: { reviewer, date: "YYYY-MM-DD", cards: { "Card Name": ["ramp", "draw"], ... } }, built from the shared
// store and the deck's plan by roleReviewDocument (lib/role-store.mjs). `needs_review` names cards that count as
// unreviewed and `changed` the ones whose text changed since review. It may carry a deck-specific
// { exceptions: { wipes: { reason } } }, which only a complete review records.
// It is complete when it names a reviewer and date and covers every nonland card; lands it omits have no role.
export function applyRoleReview(entries, seedRoles, review, roleNames) {
  if (review == null || typeof review !== 'object' || Array.isArray(review) || typeof review.cards !== 'object' || review.cards == null) {
    throw new Error('role review must be an object with a "cards" map of card name to role list');
  }
  const byName = new Map(Object.entries(review.cards).map(([name, roles]) => [normalizeName(name), { name, roles }]));
  const pending = new Set((review.needs_review ?? []).map(normalizeName));
  const missing = [];
  const badRoles = new Set();
  const counts = Object.fromEntries(roleNames.map((role) => [role, { count: 0, cards: [] }]));
  for (const { card, quantity } of entries) {
    const reviewed = byName.get(normalizeName(card.name));
    if (!reviewed || pending.has(normalizeName(card.name))) {
      if (!isLand(card) || pending.has(normalizeName(card.name))) missing.push(card.name);
      continue;
    }
    if (!Array.isArray(reviewed.roles)) throw new Error(`role review for ${reviewed.name} must be a list`);
    for (const role of new Set(reviewed.roles)) {
      if (!counts[role]) {
        badRoles.add(role);
        continue;
      }
      counts[role].count += quantity;
      counts[role].cards.push({ name: card.name, quantity });
    }
  }
  // Per-role agreement with the regex seeds, for the 95% precision gate.
  const agreement = {};
  for (const role of roleNames) {
    const seeded = new Set(seedRoles[role].cards.map((card) => card.name));
    const kept = new Set(counts[role].cards.map((card) => card.name));
    const current = (name) => byName.has(normalizeName(name)) && !pending.has(normalizeName(name));
    const reviewedSeeds = [...seeded].filter(current);
    const both = reviewedSeeds.filter((name) => kept.has(name)).length;
    agreement[role] = {
      seed: seeded.size,
      reviewed: kept.size,
      both,
      precision: reviewedSeeds.length ? both / reviewedSeeds.length : null,
      recall: kept.size ? both / kept.size : null,
      false_seeds: reviewedSeeds.filter((name) => !kept.has(name)).sort(),
      missed_by_seeds: [...kept].filter((name) => !seeded.has(name)).sort(),
      unreviewed_seeds: [...seeded].filter((name) => !current(name)).sort(),
    };
  }
  const signed = Boolean(String(review.reviewer ?? '').trim()) && /^\d{4}-\d{2}-\d{2}$/.test(String(review.date ?? ''));
  const complete = signed && missing.length === 0 && badRoles.size === 0;
  // Only the wipes exception exists for now. An unsigned, stale or reasonless exception is never recorded.
  const recordedWipes = review.exceptions?.wipes;
  const wipeReason = typeof recordedWipes?.reason === 'string' ? recordedWipes.reason.trim() : '';
  const recordingReviewer = (typeof recordedWipes?.reviewer === 'string' ? recordedWipes.reviewer.trim() : '')
    || (typeof review.reviewer === 'string' ? review.reviewer.trim() : '');
  const recordingDate = /^\d{4}-\d{2}-\d{2}$/.test(String(recordedWipes?.date ?? ''))
    ? recordedWipes.date
    : /^\d{4}-\d{2}-\d{2}$/.test(String(review.date ?? '')) ? review.date : null;
  const exceptions = complete && wipeReason
    ? { wipes: { reviewer: recordingReviewer || null, date: recordingDate, reason: wipeReason } }
    : {};
  return {
    reviewer: review.reviewer ?? null,
    date: review.date ?? null,
    complete,
    signed,
    ...(Object.keys(exceptions).length ? { exceptions } : {}),
    missing: missing.sort(),
    extra: [],
    changed: [...new Set(review.changed ?? [])].sort(),
    unknown_roles: [...badRoles].sort(),
    counts,
    agreement,
  };
}

const PLAN_BUCKETS = ['producers', 'payoffs', 'enablers', 'wincons'];
export const PLAN_RATIO = { target: 1.5, low: 1.25, high: 2 };

// Shared by the plan check and the seed draft, so both report one ratio status.
export function themePlanRatio(producers, payoffs) {
  const ratio = payoffs ? producers / payoffs : null;
  return {
    ratio,
    status: ratio == null ? 'unknown' : ratio >= PLAN_RATIO.low && ratio <= PLAN_RATIO.high ? 'ok' : 'check',
  };
}

// The theme check, from themeReviewDocument (lib/theme-playbooks.mjs): { signed, playbooks: [{ id, label, targets, cards, needs_review }] }.
// A playbook reads `reviewed` (each card's entry roles) only when the plan is signed and no flagged card lacks a
// current entry; otherwise it reads `seed` (each card's one seed role). Each playbook gets its own ratio; the
// wincons are counted once across all of them.
// `plan` is a ready document, or a theme context (themeContext) that builds the document from the deck's entries
// (an entry list carries no unresolved cards, so alternate wins read as proven only from the cards present).
// lib/analysis.mjs calls this as (entries, plan); its text keys the committed speed reference (lib/speed.mjs
// simHash), so the call stays as it was.
export function checkThemePlan(entries, plan) {
  const doc = typeof plan?.document === 'function' ? plan.document({ commanders: [], main: entries, unknown: [] }) : plan;
  if (doc == null || typeof doc !== 'object' || !Array.isArray(doc.playbooks)) throw new Error('theme plan must be a theme review document');
  const combined = Object.fromEntries(PLAN_BUCKETS.map((bucket) => [bucket, new Map()]));
  const playbooks = doc.playbooks.map((playbook) => {
    const state = doc.signed && !playbook.needs_review.length ? 'reviewed' : 'seed';
    const buckets = Object.fromEntries(PLAN_BUCKETS.map((bucket) => [bucket, { count: 0, cards: [] }]));
    for (const card of playbook.cards) {
      const roles = state === 'reviewed' ? card.reviewed : [card.seed];
      for (const bucket of PLAN_BUCKETS) {
        if (!roles.includes(bucket.slice(0, -1))) continue;
        buckets[bucket].count += card.quantity;
        buckets[bucket].cards.push(card.name);
        combined[bucket].set(normalizeName(card.name), { name: card.name, quantity: card.quantity });
      }
    }
    const ratio = themePlanRatio(buckets.producers.count, buckets.payoffs.count);
    return { id: playbook.id, label: playbook.label, state, targets: playbook.targets, buckets, ratio: ratio.ratio, ratio_status: ratio.status, needs_review: playbook.needs_review };
  });
  const buckets = Object.fromEntries(PLAN_BUCKETS.map((bucket) => [bucket, {
    count: [...combined[bucket].values()].reduce((total, entry) => total + entry.quantity, 0),
    cards: [...combined[bucket].values()].map((entry) => entry.name),
  }]));
  const needsReview = playbooks.flatMap((playbook) => playbook.needs_review);
  const [min, max] = [Math.max(...playbooks.map((playbook) => playbook.targets.wincons[0])), Math.max(...playbooks.map((playbook) => playbook.targets.wincons[1]))];
  // One playbook: its own ratio. Several: no single ratio, and the worst playbook decides the status.
  const statuses = playbooks.map((playbook) => playbook.ratio_status);
  return {
    theme: playbooks.map((playbook) => playbook.id).join(' + '),
    state: playbooks.every((playbook) => playbook.state === 'reviewed') ? 'reviewed' : 'seed',
    signed: doc.signed,
    store: doc.store ?? null,
    playbooks,
    needs_review: needsReview,
    buckets,
    ratio: playbooks.length === 1 ? playbooks[0].ratio : null,
    ratio_status: statuses.includes('check') ? 'check' : statuses.includes('unknown') ? 'unknown' : 'ok',
    wincons_status: buckets.wincons.count >= min && buckets.wincons.count <= max ? 'ok' : 'check',
  };
}
