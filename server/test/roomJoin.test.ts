import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.ts";
import type { PlayLog } from "../src/playLog.ts";

type IO = ConstructorParameters<typeof Room>[0];

function makeRoom() {
  const target = { emit() {} };
  const io = { to: () => target, in: () => target, sockets: { sockets: new Map() } } as unknown as IO;
  const log = { openRoom() {}, closeRoom() {}, record() {} } as unknown as PlayLog;
  return new Room(io, "JOIN", log);
}

describe("Room.upsertSinger", () => {
  it("a rename keeps a screen device a screen device", async () => {
    const room = makeRoom();
    room.upsertSinger("tv", "Living room", "s1", true);
    room.upsertSinger("tv", "Kitchen", "s1"); // what singer:rename does: no flag given
    assert.equal(room.singers.get("tv")?.name, "Kitchen");
    assert.equal(room.singers.get("tv")?.screen, true);
    room.upsertSinger("tv", "Kitchen", "s2", false); // an explicit flag still changes it
    assert.equal(room.singers.get("tv")?.screen, false);
    await room.dispose();
  });
});

describe("Room.admit", () => {
  it("makes the first person into a room with no host the host, and says it was a claim", async () => {
    const room = makeRoom();
    assert.deepEqual(room.admit("ann", { hostToken: undefined, screen: false }), { isHost: true, claimed: true });
    assert.equal(room.hostId, "ann");
    assert.deepEqual(room.admit("bob", { hostToken: undefined, screen: false }), { isHost: false, claimed: false }, "a second person is a guest");
    assert.equal(room.hostId, "ann");
    await room.dispose();
  });

  it("makes the holder of the host token the host without calling it a claim, and ignores a wrong token", async () => {
    const room = makeRoom();
    assert.deepEqual(room.admit("ann", { hostToken: room.hostToken, screen: false }), { isHost: true, claimed: false });
    assert.deepEqual(room.admit("bob", { hostToken: "x".repeat(32), screen: false }), { isHost: false, claimed: false });
    assert.equal(room.hostId, "ann");
    assert.equal(room.isHostToken(room.hostToken), true);
    assert.equal(room.isHostToken("nope"), false);
    assert.equal(room.isHostToken(undefined), false);
    await room.dispose();
  });

  it("never gives the host spot to a screen device, even with the token or in a room with no host", async () => {
    const room = makeRoom();
    assert.deepEqual(room.admit("tv", { hostToken: room.hostToken, screen: true }), { isHost: false, claimed: false });
    assert.equal(room.hostId, null);
    await room.dispose();
  });
});
