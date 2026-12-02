import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BoundedCache, semaphore } from "../src/boundedCache.ts";

describe("BoundedCache", () => {
  it("drops the least recently used entry when full, not the oldest stored", () => {
    const c = new BoundedCache<number>(3, 1e9);
    c.set("a", 1);
    c.set("b", 2);
    c.set("c", 3);
    c.get("a"); // a is used again
    c.set("d", 4);
    assert.equal(c.get("b"), undefined, "b was used least");
    assert.equal(c.get("a"), 1);
    assert.equal(c.size, 3);
  });

  it("expires entries after the TTL, from when they were stored", () => {
    let t = 0;
    const c = new BoundedCache<number>(10, 100, { now: () => t });
    c.set("a", 1);
    t = 90;
    assert.equal(c.get("a"), 1);
    t = 101;
    assert.equal(c.get("a"), undefined, "reading at 90 did not extend it");
  });

  it("counts the TTL from the last read when sliding", () => {
    let t = 0;
    const c = new BoundedCache<number>(10, 100, { sliding: true, now: () => t });
    c.set("a", 1);
    t = 90;
    assert.equal(c.get("a"), 1);
    t = 180;
    assert.equal(c.get("a"), 1, "90 + 90 is within 100 of the last read");
    t = 400;
    c.sweep();
    assert.equal(c.size, 0);
  });
});

describe("semaphore", () => {
  it("runs at most `limit` calls at once and finishes every call, in order", async () => {
    const run = semaphore(2);
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const jobs = Array.from({ length: 7 }, (_, i) =>
      run(async () => {
        started.push(i);
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 3));
        active--;
        return i;
      }),
    );
    assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(peak, 2);
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6]);
  });

  it("frees the slot when a call throws", async () => {
    const run = semaphore(1);
    await assert.rejects(run(async () => Promise.reject(new Error("boom"))));
    assert.equal(await run(async () => "next"), "next");
  });
});
