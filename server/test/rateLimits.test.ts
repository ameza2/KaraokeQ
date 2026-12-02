import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { io, type Socket } from "socket.io-client";
import { Client, createRoom, startServer, wait, type TestServer } from "./harness.ts";

/**
 * The per-device limits at their real size (the harness normally scales them up so other tests can
 * open many sockets and rooms from one address): rooms, sockets, expensive events, and the HTTP routes
 * that cost something. Every request here comes from one address, 127.0.0.1 or ::1.
 */
let server: TestServer;
let rooms: { code: string; hostToken?: string }[];

before(async () => {
  server = await startServer({ KARAOKE_RATE_SCALE: "1", KARAOKE_MAX_SOCKETS_PER_ADDRESS: "8", KARAOKE_MAX_ROOMS_PER_ADDRESS: "3" });
  rooms = [];
  for (let i = 0; i < 3; i++) rooms.push(await createRoom(server.url)); // this device's whole share
});
after(async () => void (await server.stop()));

type Opened = { socket: Socket } | { error: Error };
const openSocket = (): Promise<Opened> =>
  new Promise((resolve) => {
    const socket = io(server.url, { transports: ["websocket"], forceNew: true, reconnection: false });
    socket.on("connect", () => resolve({ socket }));
    socket.on("connect_error", (error) => {
      socket.close();
      resolve({ error });
    });
  });

describe("rooms per device", () => {
  it("lets one device keep a few rooms open, then asks it to reuse them", async () => {
    const res = await fetch(`${server.url}/api/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 429);
    assert.match(((await res.json()) as { error: string }).error, /several rooms open/);
  });
});

describe("expensive socket events", () => {
  it("shares one per-minute budget between all of a device's sockets, so a second socket buys nothing", async () => {
    const a = new Client(server.url, "amy");
    const b = new Client(server.url, "bob");
    assert.equal((await a.join(rooms[1].code)).ok, true);
    assert.equal((await b.join(rooms[1].code)).ok, true);
    // history:get is allowed 60 a minute per device. Two sockets alternate, 35 each: neither is near its own
    // burst limit of 60, but together they are over the device's.
    const answers: { ok: boolean; error?: string }[] = [];
    for (let i = 0; i < 35; i++) for (const c of [a, b]) answers.push(await c.ask("history:get"));
    assert.equal(answers.filter((r) => r.ok).length, 60);
    const slowed = answers.filter((r) => !r.ok);
    assert.equal(slowed.length, 10);
    assert.ok(slowed.every((r) => /Slow down/.test(r.error ?? "")));
    a.close();
    b.close();
    await wait(300);
  });

  it("allows only six cast:pair attempts a minute, then answers Slow down without looking at the code", async () => {
    const host = new Client(server.url, "hosty");
    assert.equal((await host.join(rooms[0].code, rooms[0].hostToken)).isHost, true);
    const answers: { ok: boolean; error?: string }[] = [];
    for (let i = 0; i < 8; i++) answers.push(await host.ask("cast:pair", { code: "123" })); // not 12 digits: never sent to YouTube
    assert.deepEqual(
      answers.map((r) => /12 digits/.test(r.error ?? "")),
      [true, true, true, true, true, true, false, false],
    );
    assert.match(answers[6].error ?? "", /Slow down/);
    host.close();
    await wait(300);
  });
});

describe("HTTP routes that cost something", () => {
  it("serves 60 QR codes a minute to one device, then answers 429", async () => {
    const qr = (n: number) => fetch(`${server.url}/api/qr?url=${encodeURIComponent(`http://example.com/${n}`)}`);
    let ok = 0;
    for (let i = 0; i < 60; i++) if ((await qr(i)).status === 200) ok++;
    assert.equal(ok, 60);
    assert.equal((await qr(61)).status, 429);
  });

  it("answers 429 to the 121st /api/info in a minute", async () => {
    let last = 0;
    for (let i = 0; i < 121; i++) last = (await fetch(`${server.url}/api/info`)).status;
    assert.equal(last, 429);
  });
});

describe("sockets per device", () => {
  it("refuses a connection past the limit, and takes the next one once another closes", async () => {
    const open: Socket[] = [];
    for (let i = 0; i < 8; i++) {
      const o = await openSocket();
      assert.ok("socket" in o, `socket ${i + 1} connected`);
      if ("socket" in o) open.push(o.socket);
    }
    const refused = await openSocket();
    assert.ok("error" in refused, "the ninth is refused");
    if ("error" in refused) assert.match(refused.error.message, /Too many open connections/);

    open[0].close();
    let again: Opened = refused;
    for (let i = 0; i < 40 && "error" in again; i++) {
      await wait(50);
      again = await openSocket();
    }
    assert.ok("socket" in again, "a slot was freed by closing a socket");
    if ("socket" in again) open.push(again.socket);
    for (const s of open) s.close();
  });
});
