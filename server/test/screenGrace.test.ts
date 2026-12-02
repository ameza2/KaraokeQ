import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.ts";
import type { PlayLog } from "../src/playLog.ts";

type IO = ConstructorParameters<typeof Room>[0];

function roomWithScreen() {
  const target = { emit: () => {} };
  const io = { to: () => target, in: () => target, sockets: { sockets: new Map() } } as unknown as IO;
  const log = { openRoom() {}, closeRoom() {}, record() {} } as unknown as PlayLog;
  const room = new Room(io, "TEST", log);
  room.screenGraceMs = 20;
  room.upsertSinger("ann", "Ann", "sock-ann");
  room.add({ videoId: "one", title: "One", channel: "c", duration: "3:00" }, "ann");
  room.screens.add("screen-1");
  return room;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a screen that disconnects without being stopped", () => {
  it("leaves the song as it was during the grace period, then shows it paused and held", async () => {
    const room = roomWithScreen();
    room.disconnect("screen-1");
    assert.equal(room.paused, false, "a reload is not a stop");
    await wait(250);
    assert.equal(room.paused, true);
    room.screens.add("screen-2");
    room.resumeIfHeld(); // what screen:join does
    assert.equal(room.paused, false, "the next screen starts it");
    await room.dispose();
  });

  it("does nothing when a screen is back in time", async () => {
    const room = roomWithScreen();
    room.disconnect("screen-1");
    room.screens.add("screen-1b");
    room.resumeIfHeld();
    await wait(250);
    assert.equal(room.paused, false);
    await room.dispose();
  });

  it("does not undo a pause someone chose, or pause a room that is casting", async () => {
    const chosen = roomWithScreen();
    chosen.paused = true;
    chosen.disconnect("screen-1");
    await wait(250);
    chosen.screens.add("screen-2");
    chosen.resumeIfHeld();
    assert.equal(chosen.paused, true, "a deliberate pause stays");
    await chosen.dispose();

    const casting = roomWithScreen();
    casting.disconnect("screen-1");
    casting.mode = "lounge";
    await wait(250);
    assert.equal(casting.paused, false, "the cast's own state is left alone");
    await casting.dispose();
  });
});
