import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.ts";
import type { PlayLog } from "../src/playLog.ts";

type IO = ConstructorParameters<typeof Room>[0];

function makeRoom() {
  const states: unknown[] = [];
  const target = { emit: (event: string, payload: unknown) => void (event === "room:state" && states.push(payload)) };
  const io = { to: () => target, in: () => target, sockets: { sockets: new Map() } } as unknown as IO;
  const log = { openRoom() {}, closeRoom() {}, record() {} } as unknown as PlayLog;
  return { room: new Room(io, "BCST", log), states };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Room.broadcast", () => {
  it("sends the first change at once and a burst after it as one more, carrying the latest state", async () => {
    const { room, states } = makeRoom();
    room.upsertSinger("ann", "Ann", "s1");
    room.broadcast();
    assert.equal(states.length, 1, "the first goes out straight away");
    for (const n of ["Ann B", "Ann C", "Ann D"]) {
      room.upsertSinger("ann", n, "s1");
      room.broadcast();
    }
    assert.equal(states.length, 1, "the burst waits");
    await wait(Room.BROADCAST_GAP_MS + 80);
    assert.equal(states.length, 2, "and goes out as a single state");
    assert.equal((states[1] as { singers: { name: string }[] }).singers[0].name, "Ann D", "the latest one");
    await wait(Room.BROADCAST_GAP_MS + 80);
    assert.equal(states.length, 2, "nothing more is sent when nothing changed");
    await room.dispose();
  });

  it("goes out at once again after a quiet gap", async () => {
    const { room, states } = makeRoom();
    room.broadcast();
    await wait(Room.BROADCAST_GAP_MS + 80);
    room.broadcast();
    assert.equal(states.length, 2);
    await room.dispose();
  });
});
