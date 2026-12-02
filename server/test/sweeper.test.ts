import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { onSweep, runDueSweeps } from "../src/sweeper.ts";

describe("sweeper", () => {
  it("runs a job once its interval has passed, and not before", () => {
    let runs = 0;
    const stop = onSweep(() => runs++, 1000);
    const t0 = Date.now();
    runDueSweeps(t0 + 500);
    assert.equal(runs, 0);
    runDueSweeps(t0 + 1001);
    assert.equal(runs, 1);
    runDueSweeps(t0 + 1500);
    assert.equal(runs, 1, "the interval counts from the last run");
    runDueSweeps(t0 + 2100);
    assert.equal(runs, 2);
    stop();
  });

  it("keeps running the other jobs when one throws, and stops a job when asked", () => {
    let good = 0;
    const originalError = console.error;
    console.error = () => {};
    const stopBad = onSweep(() => { throw new Error("boom"); }, 10);
    const stopGood = onSweep(() => good++, 10);
    runDueSweeps(Date.now() + 100);
    console.error = originalError;
    assert.equal(good, 1);
    stopGood();
    runDueSweeps(Date.now() + 1000);
    assert.equal(good, 1, "a stopped job no longer runs");
    stopBad();
  });
});
