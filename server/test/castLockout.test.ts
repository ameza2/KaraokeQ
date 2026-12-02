import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Blocklist } from "../src/blocklist.ts";
import { hostHandlers } from "../src/sockets/hostHandlers.ts";
import type { SocketContext } from "../src/sockets/context.ts";

/**
 * The real `cast:pair` handler with a stub room, so nothing is sent to YouTube. What the stub answers
 * stands in for YouTube: a code it refuses (`rejected`), a code that never left the server or a failed
 * call (no `rejected`), or a TV.
 */
type Answer = { error: string; rejected?: true } | { name: string };
type Ack = { ok: boolean; error?: string; name?: string };

let dir: string;
let now: number;
let blocklist: Blocklist;
let answers: Answer[];
let calls: number;

before(() => void (dir = mkdtempSync(path.join(tmpdir(), "karaoke-cast-lockout-"))));
after(() => rmSync(dir, { recursive: true, force: true }));

const REFUSED: Answer = { error: "YouTube didn't accept that code. Check it on the TV (codes expire).", rejected: true };
const NOT_SENT: Answer = { error: "The TV code is 12 digits (Settings → Link with TV code)." };
const TV: Answer = { name: "Living room" };

function pairer(address = "10.0.0.5") {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const room = { pairCast: async () => (calls++, answers.shift() ?? REFUSED) };
  const ctx = {
    socket: { on: (event: string, fn: (...args: unknown[]) => unknown) => void handlers.set(event, fn) },
    room: () => undefined,
    singerId: () => "host",
    hostRoom: () => room,
    blocklist,
    address: () => address,
  } as unknown as SocketContext;
  hostHandlers(ctx);
  return (code = "123456789012") => new Promise<Ack>((resolve) => void handlers.get("cast:pair")!({ code }, resolve));
}

beforeEach(() => {
  now = 1_000_000;
  calls = 0;
  answers = [];
  blocklist = new Blocklist(path.join(dir, String(Math.random())), { now: () => now, recheckMs: 0 });
});

describe("cast:pair lockout", () => {
  it("answers with YouTube's message for four refused codes, then times the device out on the fifth", async () => {
    const pair = pairer();
    for (let i = 0; i < 4; i++) assert.match((await pair()).error ?? "", /didn't accept that code/);
    const fifth = await pair();
    assert.match(fifth.error ?? "", /Try again in 5 minutes/);
    assert.equal(calls, 5);
  });

  it("does not call YouTube at all while the device is in a timeout, even for a code that would work", async () => {
    const pair = pairer();
    for (let i = 0; i < 5; i++) await pair();
    answers.push(TV);
    assert.match((await pair()).error ?? "", /Try again in/);
    assert.equal(calls, 5, "the sixth attempt never reached the room");
  });

  it("lets the device try again when the timeout ends, and times it out again on the next refused code", async () => {
    const pair = pairer();
    for (let i = 0; i < 5; i++) await pair();
    now += 5 * 60e3 + 1;
    answers.push(TV);
    assert.deepEqual(await pair(), { ok: true, name: "Living room" });
    for (let i = 0; i < 4; i++) await pair();
    assert.match((await pair()).error ?? "", /Try again/, "five refused codes in a row start a new timeout");
  });

  it("never blocks the device for good, however many codes are refused", async () => {
    const pair = pairer();
    for (let i = 0; i < 30; i++) {
      await pair();
      now += 5 * 60e3 + 1;
    }
    assert.equal(blocklist.isPermanent("10.0.0.5"), false);
    answers.push(TV);
    assert.equal((await pair()).ok, true);
  });

  it("does not count a code that never reached YouTube, or a failed call", async () => {
    const pair = pairer();
    for (let i = 0; i < 12; i++) {
      answers.push(i % 2 ? NOT_SENT : { error: "YouTube pairing failed (500)." });
      assert.equal((await pair("12")).ok, false);
    }
    answers.push(TV);
    assert.equal((await pair()).ok, true, "twelve failures that were not wrong codes left no timeout behind");
  });

  it("clears the run of refused codes after a successful pairing", async () => {
    const pair = pairer();
    for (let i = 0; i < 4; i++) await pair();
    answers.push(TV);
    assert.equal((await pair()).ok, true);
    for (let i = 0; i < 4; i++) assert.match((await pair()).error ?? "", /didn't accept that code/);
  });

  it("keeps devices apart", async () => {
    const mine = pairer("10.0.0.5");
    const theirs = pairer("10.0.0.6");
    for (let i = 0; i < 5; i++) await mine();
    answers.push(TV);
    assert.equal((await theirs()).ok, true);
  });

  it("shows up in the timeouts the admin Devices tab lists, under the cast scope", async () => {
    const pair = pairer();
    for (let i = 0; i < 5; i++) await pair();
    assert.deepEqual(blocklist.temporary().map((t) => [t.key, t.scope, t.fails]), [["10.0.0.5", "cast", 5]]);
  });
});
