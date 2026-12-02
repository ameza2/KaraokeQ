import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client, createRoom, startServer, video, type TestServer } from "./harness.ts";

let server: TestServer;
let cookie = "";
const clients: Client[] = [];

before(async () => {
  server = await startServer();
  const json = { "content-type": "application/json" };
  const res = await fetch(`${server.url}/api/admin/login`, { method: "POST", headers: json, body: JSON.stringify({ username: "Administrator", password: "password" }) });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const changed = await fetch(`${server.url}/api/admin/password`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ current: "password", next: "a-better-one" }) });
  cookie = (changed.headers.get("set-cookie") ?? "").split(";")[0]!;
});
after(async () => {
  clients.forEach((c) => c.close());
  await server.stop();
});

const get = (p: string) => fetch(`${server.url}/api/admin${p}`, { headers: { cookie } });
type Summary = { code: string; singers: number; singersOnline: number; queueLength: number; hostName: string | null; screenConnected: boolean };

async function partyWithSong(name: string, title: string) {
  const { code, hostToken } = await createRoom(server.url);
  const host = new Client(server.url, `h-${code}`, name);
  clients.push(host);
  await host.join(code, hostToken);
  await host.add({ ...video(), title }); // the first song goes on stage
  await host.add({ ...video(), title: `${title} two` });
  return { code, host };
}

describe("admin rooms list", () => {
  it("needs a session", async () => {
    assert.equal((await fetch(`${server.url}/api/admin/rooms`)).status, 401);
    assert.equal((await fetch(`${server.url}/api/admin/rooms/ABCD`)).status, 401);
  });

  it("lists a summary per room, not the queue, history or screen code", async () => {
    const { code } = await partyWithSong("Dana", "Total Eclipse");
    const body = (await (await get("/rooms")).json()) as { total: number; rooms: (Summary & Record<string, unknown>)[] };
    const row = body.rooms.find((r) => r.code === code)!;
    assert.equal(row.hostName, "Dana");
    assert.equal(row.singers, 1);
    assert.equal(row.singersOnline, 1);
    assert.equal(row.queueLength, 1, "one on stage, one waiting");
    assert.equal(row.screenConnected, false);
    for (const heavy of ["queue", "history", "nowPlaying", "singers.list", "screenCode", "settings"]) assert.equal(heavy in row, false, `${heavy} is not in the list`);
    assert.ok(body.total >= body.rooms.length);
    assert.ok((body as unknown as { online: number }).online >= 1, "the singers online, whatever the search");
  });

  it("searches by room code, a person or a song title, on the server", async () => {
    const a = await partyWithSong("Zelda", "Bohemian Rhapsody");
    const b = await partyWithSong("Marcus", "Yellow Submarine");
    const codesFor = async (q: string) => ((await (await get(`/rooms?q=${encodeURIComponent(q)}`)).json()) as { rooms: Summary[] }).rooms.map((r) => r.code);
    assert.deepEqual(await codesFor("zelda"), [a.code]);
    assert.deepEqual(await codesFor("submarine"), [b.code]);
    assert.deepEqual(await codesFor("yellow submarine two"), [b.code], "a queued song counts, not only the one on stage");
    assert.deepEqual(await codesFor(a.code.toLowerCase()), [a.code]);
    assert.deepEqual(await codesFor("nobody has this"), []);
    const all = (await (await get("/rooms?q=")).json()) as { total: number; rooms: Summary[] };
    assert.equal(all.rooms.length, all.total, "an empty search lists every room");
  });

  it("gives one room in full when asked, and 404 for a room that does not exist", async () => {
    const { code } = await partyWithSong("Priya", "Yesterday");
    const detail = (await (await get(`/rooms/${code}`)).json()) as { now: number; room: { code: string; screenCode: string; queue: { title: string }[]; nowPlaying: { title: string } | null } };
    assert.equal(detail.room.code, code);
    assert.equal(detail.room.nowPlaying?.title, "Yesterday");
    assert.deepEqual(detail.room.queue.map((q) => q.title), ["Yesterday two"]);
    assert.match(detail.room.screenCode, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal((await get("/rooms/ZZZZ")).status, 404);
  });
});
