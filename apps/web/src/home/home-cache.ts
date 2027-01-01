const cache = new Map<string, unknown>();

export function readHomeCache<T>(key: string): T | undefined {
  return cache.get(key) as T | undefined;
}

export function writeHomeCache<T>(key: string, value: T): void {
  cache.set(key, value);
}

export function clearHomeCache(): void {
  cache.clear();
}
