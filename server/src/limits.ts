/**
 * Shared building blocks for per-address limits (HTTP routes, socket events, connections).
 *
 * `KARAOKE_RATE_SCALE` multiplies every limit built with `scaled()`. It is 1 in normal use; the
 * test harness raises it so tests that open many sockets and rooms from one address are not
 * throttled, and the limit tests set it back to 1.
 */
const scale = Number(process.env.KARAOKE_RATE_SCALE);
export const RATE_SCALE = scale > 0 ? scale : 1;
export const scaled = (n: number) => Math.max(1, Math.round(n * RATE_SCALE));

/** Simple fixed-window rate limiter keyed by address (or any string). Returns false once `limit` is passed in a window. */
export function rateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { start: number; count: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
  }, windowMs).unref();
  return (key: string) => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || now - h.start > windowMs) {
      hits.set(key, { start: now, count: 1 });
      return true;
    }
    return ++h.count <= limit;
  };
}

/**
 * A token bucket per key: `burst` actions at once, then `perSecond` sustained. Used for the budget
 * all of one address's sockets share.
 */
export function bucketLimiter(burst: number, perSecond: number) {
  const buckets = new Map<string, { tokens: number; last: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (now - b.last > 60e3) buckets.delete(k);
  }, 60e3).unref();
  return (key: string) => {
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: burst, last: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * perSecond);
    b.last = now;
    buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}
