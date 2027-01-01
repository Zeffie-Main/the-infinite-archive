// #1113: one deterministic list of what the analysis could not know. It is kit
// output only: the app shows it in the developer-only Checks view, never to users (D127).

import { reviewedPreconMetrics } from './reviewed-precon-metrics.mjs';

const asList = (value) => (Array.isArray(value) ? value : []);

export function collectGaps(analysis) {
  const gaps = [];
  const add = (kind, name, reason, source) => {
    if (typeof name !== 'string' || !name.trim()) return;
    gaps.push({ kind, name, reason, source });
  };

  for (const name of asList(analysis?.unknownNames)) {
    add('unknown-card', name, 'card not found in the card data', 'analysis');
  }

  const mana = analysis?.manaSources ?? {};
  for (const name of asList(mana.conditionalSources)) {
    add('conditional-mana-source', name, 'mana production is conditional', 'mana-sources');
  }
  for (const name of asList(mana.unclassifiedSources)) {
    add('unclassified-mana-source', name, 'mana source could not be classified', 'mana-sources');
  }
  for (const name of asList(mana.unclassifiedDemand)) {
    add('unclassified-mana-demand', name, 'mana demand could not be classified', 'mana-sources');
  }
  if (analysis?.colorIdentity === null) {
    add('unknown-color-identity', 'commander colour identity', 'commander colour identity is unknown', 'analysis');
  }

  const estimate = analysis?.bracket?.estimate;
  for (const label of asList(estimate?.verdict?.unchecked)) {
    add('unchecked-bracket-rule', label, 'bracket rule is unchecked', 'bracket');
  }
  for (const label of asList(estimate?.firm?.unchecked)) {
    // firm.unchecked repeats the verdict rules and appends the unknown-card count,
    // which is already named per card above.
    if (!/\bunresolved card/.test(label)) add('unchecked-bracket-rule', label, 'bracket rule is unchecked', 'bracket');
  }

  for (const metric of asList(analysis?.precon?.metrics)) {
    if (metric?.status === 'unknown') {
      add('unknown-precon-metric', metric.label, 'precon metric value is unknown', 'precon');
    } else if (metric?.status === 'unreviewed') {
      const review = reviewedPreconMetrics.metrics[metric.key];
      if (review?.definition && review.target === metric.target && analysis.precon.source === reviewedPreconMetrics.corpus) continue;
      add('unreviewed-precon-metric', metric.label, 'precon metric has no review', 'precon');
    }
  }

  const byKey = new Map();
  for (const gap of gaps) byKey.set(JSON.stringify([gap.kind, gap.name, gap.reason, gap.source]), gap);
  return [...byKey.values()].sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) ||
      left.name.localeCompare(right.name) ||
      left.reason.localeCompare(right.reason) ||
      left.source.localeCompare(right.source),
  );
}
