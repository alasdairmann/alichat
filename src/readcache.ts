// Answers to the console's expensive counting queries (Home's numbers, the Inbox total), kept a few minutes in this
// isolate's memory. Each Home load used to re-read every contact, message and send in its range: about 230,000 rows
// at 500 new contacts a day, so a few dozen loads alone were the free plan's 5 million reads. Nothing is written to
// the database, and a busy isolate answers repeat loads from memory; a new one just reads again.
//
// Same shape as D1's prepare().bind().first()/all(), so a page swaps `env.DB` for `cachedReads(env.DB, now)`.
// Callers bind times rounded to `slot(now)`, or the key changes on every load and nothing is ever reused.

export const READ_CACHE_MS = 5 * 60_000;
const MAX_ENTRIES = 300;
type Store = Map<string, { at: number; value: Promise<unknown> }>;
// One store per database binding, so two installs (or two tests) sharing an isolate never see each other's numbers.
let stores = new WeakMap<D1Database, Store>();

// `now` rounded down to the cache period: bind this instead of `now` so the same question asks the same thing.
export const slot = (now: number) => Math.floor(now / READ_CACHE_MS) * READ_CACHE_MS;

export interface CachedStatement {
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
}

export function cachedReads(d1: D1Database, now: number) {
  let store = stores.get(d1);
  if (!store) stores.set(d1, (store = new Map()));
  const mine = store;
  const remember = <R>(key: string, run: () => Promise<R>): Promise<R> => {
    const hit = mine.get(key);
    if (hit && now - hit.at < READ_CACHE_MS) return hit.value as Promise<R>;
    const value = run();
    mine.set(key, { at: now, value });
    value.catch(() => mine.delete(key)); // a failed read isn't an answer: ask again next time
    while (mine.size > MAX_ENTRIES) mine.delete(mine.keys().next().value as string);
    return value;
  };
  return {
    prepare(sql: string): CachedStatement & { bind(...binds: unknown[]): CachedStatement } {
      const bound = (...binds: unknown[]): CachedStatement => {
        const key = `${sql}\u0000${JSON.stringify(binds)}`;
        const stmt = () => (binds.length ? d1.prepare(sql).bind(...binds) : d1.prepare(sql));
        return {
          first: <T>() => remember(`first\u0000${key}`, () => stmt().first<T>()),
          all: <T>() => remember(`all\u0000${key}`, async () => ({ results: (await stmt().all<T>()).results })),
        };
      };
      return { ...bound(), bind: bound };
    },
  };
}

// Tests start from an empty cache.
export function clearReadCache(): void {
  stores = new WeakMap();
}
