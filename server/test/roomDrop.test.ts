import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.ts";
import type { PlayLog } from "../src/playLog.ts";

type IO = ConstructorParameters<typeof Room>[0];

/** A server that goes nowhere: the room's own logic, with every emit recorded. */
function makeRoom() {
  const sent: { event: string; payload: unknown }[] = [];
  const target = { emit: (event: string, payload: unknown) => void sent.push({ event, payload }) };
  const io = { to: () => target, in: () => target, sockets: { sockets: new Map() } } as unknown as IO;
  const log = { openRoom() {}, closeRoom() {}, record() {} } as unknown as PlayLog;
  const room = new Room(io, "TEST", log);
  for (const id of ["ann", "bob"]) room.upsertSinger(id, id, `sock-${id}`);
  return { room, sent };
}
const song = (videoId: string) => ({ videoId, title: `Song ${videoId}`, channel: "c", duration: "3:00" });

describe("Room.dropWhere", () => {
  it("takes matching songs out of the queue without touching history", async () => {
    const { room } = makeRoom();
    room.add(song("on-stage"), "ann");
    room.add(song("keep"), "bob");
    room.add(song("drop"), "ann");
    const told: string[] = [];
    const dropped = room.dropWhere((x) => x.videoId === "drop", (d) => told.push(...d.map((x) => x.videoId)));
    assert.deepEqual(dropped.map((x) => x.videoId), ["drop"]);
    assert.deepEqual(told, ["drop"], "the callback saw what was dropped");
    assert.deepEqual(room.queue.map((x) => x.videoId), ["keep"]);
    assert.equal(room.history.length, 0, "dropped, not played");
    assert.equal(room.nowPlaying?.videoId, "on-stage");
    await room.dispose();
  });

  it("starts the next song when the one on stage is dropped, and tells the callback first", async () => {
    const { room } = makeRoom();
    room.add(song("on-stage"), "ann");
    room.add(song("next"), "bob");
    const order: string[] = [];
    room.dropWhere(
      (x) => x.videoId === "on-stage",
      () => order.push(`told while "${room.nowPlaying?.videoId}" was still on stage`),
    );
    assert.deepEqual(order, ['told while "on-stage" was still on stage']);
    assert.equal(room.nowPlaying?.videoId, "next");
    assert.equal(room.history.length, 0);
    await room.dispose();
  });

  it("does nothing, and says nothing, when nothing matches", async () => {
    const { room, sent } = makeRoom();
    room.add(song("a"), "ann");
    const before = sent.length;
    assert.deepEqual(room.dropWhere(() => false, () => assert.fail("no callback without a match")), []);
    assert.equal(sent.length, before);
    await room.dispose();
  });
});
