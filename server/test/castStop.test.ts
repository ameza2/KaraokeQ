import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Blocklist } from "../src/blocklist.ts";
import { hostHandlers } from "../src/sockets/hostHandlers.ts";
import type { SocketContext } from "../src/sockets/context.ts";

/** The real `cast:stop` handler with a stub room: who may stop the cast without being the host or the screen. */
type Ack = { ok: boolean; error?: string };
let dir: string;
before(() => void (dir = mkdtempSync(path.join(tmpdir(), "karaoke-cast-stop-"))));
after(() => rmSync(dir, { recursive: true, force: true }));

function setup(opts: { host: boolean; casting?: boolean; inRoom?: boolean; unclaimed?: boolean }) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let stopped = 0;
  const room = {
    lounge: opts.casting === false ? null : {},
    hostId: opts.unclaimed ? null : "host-id",
    everHadScreen: !opts.unclaimed,
    screenAllowed: (c: { screenCode?: string }) => opts.unclaimed === true || c.screenCode === "SCREEN",
    stopCast: async () => void stopped++,
  };
  const blocklist = new Blocklist(path.join(dir, String(Math.random())), { recheckMs: 0 });
  const ctx = {
    socket: { on: (event: string, fn: (...args: unknown[]) => unknown) => void handlers.set(event, fn) },
    room: () => (opts.inRoom === false ? undefined : room),
    singerId: () => "someone",
    hostRoom: () => (opts.host ? room : undefined),
    blocklist,
    address: () => "10.0.0.9",
  } as unknown as SocketContext;
  hostHandlers(ctx);
  const stop = (p: object = {}) => new Promise<Ack>((resolve) => void handlers.get("cast:stop")!(p, resolve));
  return { stop, stopped: () => stopped, blocklist };
}

describe("cast:stop", () => {
  it("lets the host (or the active screen) stop it without a code", async () => {
    const t = setup({ host: true });
    assert.equal((await t.stop()).ok, true);
    assert.equal(t.stopped(), 1);
  });

  it("lets the screen that the cast replaced stop it with its screen code", async () => {
    const t = setup({ host: false });
    assert.equal((await t.stop({ screenCode: "SCREEN" })).ok, true);
    assert.equal(t.stopped(), 1);
  });

  it("refuses anyone else, and counts the wrong code against the device", async () => {
    const t = setup({ host: false });
    for (let i = 0; i < 4; i++) assert.match((await t.stop({ screenCode: "nope" })).error ?? "", /Only the host or the screen/);
    assert.match((await t.stop({ screenCode: "nope" })).error ?? "", /Try again in/, "the fifth wrong code starts a timeout");
    assert.equal(t.stopped(), 0);
  });

  it("answers when there is no cast, or the socket is not in a room", async () => {
    assert.match((await setup({ host: true, casting: false }).stop()).error ?? "", /No YouTube cast/);
    assert.match((await setup({ host: true, inRoom: false }).stop()).error ?? "", /Join the room/);
  });
});

describe("cast:stop in a room nobody has claimed", () => {
  it("refuses a guest even though the screen rule would let anyone in", async () => {
    const t = setup({ host: false, unclaimed: true });
    assert.match((await t.stop()).error ?? "", /Only the host or the screen/);
    assert.equal(t.stopped(), 0);
  });
});
