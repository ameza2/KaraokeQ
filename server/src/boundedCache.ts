/**
 * A map that cannot grow without bound: at most `max` entries (the least recently used goes
 * first) and each entry expires `ttlMs` after it was stored, or after it was last read when
 * `sliding` is on. Expired entries are dropped when touched and by `sweep()`.
 */
export class BoundedCache<V> {
  private map = new Map<string, { v: V; at: number }>();

  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
    private readonly opts: { sliding?: boolean; now?: () => number } = {},
  ) {}

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    const t = this.now();
    if (t - e.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    if (this.opts.sliding) e.at = t;
    this.map.delete(key); // re-insert: the map stays ordered by last use
    this.map.set(key, e);
    return e.v;
  }

  set(key: string, v: V) {
    this.map.delete(key);
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, { v, at: this.now() });
  }

  delete(key: string) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }

  /** The stored values, without counting as a use. */
  values(): V[] {
    return [...this.map.values()].map((e) => e.v);
  }

  /** Drop every expired entry. */
  sweep() {
    const t = this.now();
    for (const [key, e] of this.map) if (t - e.at > this.ttlMs) this.map.delete(key);
  }
}

/** At most `limit` of the wrapped calls run at once; the rest wait their turn, in order. */
export function semaphore(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve)); // the finishing call hands over its slot
    else active++;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
