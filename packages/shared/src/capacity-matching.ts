interface Edge {
  to: number;
  reverse: number;
  remaining: number;
  initial: number;
}
export function maximumCapacityMatching(
  demands: number[],
  capacities: number[],
  pairs: { demand: number; pool: number }[],
): number[] {
  if (demands.length > 20000 || capacities.length > 120000 || pairs.length > 250000)
    throw new RangeError("Capacity matching exceeds supported bounds");
  if ([...demands, ...capacities].some((value) => !Number.isSafeInteger(value) || value < 0))
    throw new RangeError("Matching requires known nonnegative integer capacities");
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (
      !Number.isInteger(pair.demand) ||
      pair.demand < 0 ||
      pair.demand >= demands.length ||
      !Number.isInteger(pair.pool) ||
      pair.pool < 0 ||
      pair.pool >= capacities.length
    )
      throw new RangeError("Matching edge is outside its declared capacity graph");
    const key = `${pair.demand}:${pair.pool}`;
    if (seen.has(key)) throw new RangeError("Duplicate matching edge");
    seen.add(key);
  }
  const source = 0,
    entryStart = 1,
    poolStart = entryStart + demands.length,
    sink = poolStart + capacities.length;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const add = (from: number, to: number, capacity: number) => {
    const edge = { to, reverse: graph[to]!.length, remaining: capacity, initial: capacity };
    graph[from]!.push(edge);
    graph[to]!.push({ to: from, reverse: graph[from]!.length - 1, remaining: 0, initial: 0 });
    return edge;
  };
  demands.forEach((quantity, index) => add(source, entryStart + index, quantity));
  const evidence = pairs.map((pair) => add(entryStart + pair.demand, poolStart + pair.pool, demands[pair.demand]!));
  capacities.forEach((quantity, index) => add(poolStart + index, sink, quantity));
  for (;;) {
    const previous: { node: number; edge: Edge }[] = [],
      visited = new Set([source]),
      queue = [source];
    for (let at = 0; at < queue.length && !visited.has(sink); at++) {
      const node = queue[at]!;
      for (const edge of graph[node]!) {
        if (edge.remaining <= 0 || visited.has(edge.to)) continue;
        visited.add(edge.to);
        previous[edge.to] = { node, edge };
        queue.push(edge.to);
      }
    }
    if (!visited.has(sink)) break;
    let amount = Number.MAX_SAFE_INTEGER;
    for (let node = sink; node !== source; node = previous[node]!.node)
      amount = Math.min(amount, previous[node]!.edge.remaining);
    for (let node = sink; node !== source; node = previous[node]!.node) {
      const { edge } = previous[node]!;
      edge.remaining -= amount;
      graph[edge.to]![edge.reverse]!.remaining += amount;
    }
  }
  return evidence.map((edge) => edge.initial - edge.remaining);
}
