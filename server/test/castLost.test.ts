import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/rooms/room.ts";
import { LoungeOutput } from "../src/playback/lounge.ts";
import type { PlayLog } from "../src/playLog.ts";

type IO = ConstructorParameters<typeof Room>[0];
type Target = ConstructorParameters<typeof LoungeOutput>[0];

/** A TV that is never contacted: records what the room asked of it. */
class FakeTv extends LoungeOutput {
  calls: string[] = [];
  constructor(id: string) {
    super({ name: "Living room", screenId: id, loungeToken: "t" } as unknown as Target);
  }
  override play = async () => void this.calls.push("play");
  override syncNow = async () => void this.calls.push("sync");
  override stop = async () => void this.calls.push("stop");
  override dispose = async () => void this.calls.push("dispose");
}

function castingRoom() {
  const sent: { event: string; payload: unknown }[] = [];
  const target = { emit: (event: string, payload: unknown) => void sent.push({ event, payload }) };
  const io = { to: () => target, in: () => target, sockets: { sockets: new Map() } } as unknown as IO;
  const log = { openRoom() {}, closeRoom() {}, record() {} } as unknown as PlayLog;
  const room = new Room(io, "TEST", log);
  room.upsertSinger("ann", "Ann", "sock-ann");
  room.assignHost("ann", "ann");
  room.add({ videoId: "one", title: "One", channel: "c", duration: "3:00" }, "ann");
  const tv = new FakeTv(`tv-${Math.random()}`);
  room["cast"]["startCast"](tv);
  return { room, tv, sent };
}

describe("a lost YouTube cast", () => {
  it("is ended, so it is not retried: the room goes back to the screen output and the host is told", async () => {
    const { room, tv, sent } = castingRoom();
    assert.equal(room.mode, "lounge");
    tv.emit("lost");
    await new Promise((r) => setImmediate(r));
    assert.equal(room.mode, "screen");
    assert.equal(room.lounge, null);
    assert.ok(tv.calls.includes("dispose"), "the link is closed, which stops its retry loop");
    assert.equal(tv.calls.includes("stop"), false, "the TV is not sent a stop it cannot receive");
    assert.equal(room.nowPlaying?.videoId, "one", "the song stays on stage for the next output");
    assert.ok(sent.some((m) => JSON.stringify(m.payload).includes("Lost contact")), "the host is told");
    await room.dispose();
  });

  it("ignores a late 'lost' from a TV that is no longer the room's output", async () => {
    const { room, tv } = castingRoom();
    await room.useScreen(); // stopped by hand first
    const before = room.mode;
    tv.emit("lost");
    await new Promise((r) => setImmediate(r));
    assert.equal(room.mode, before);
    await room.dispose();
  });
});

describe("stopping a YouTube cast", () => {
  it("ends it completely: the TV is told to stop, and the song and queue stay on hold", async () => {
    const { room, tv } = castingRoom();
    room.add({ videoId: "two", title: "Two", channel: "c", duration: "3:00" }, "ann");
    await room.stopCast();
    assert.equal(room.mode, "screen");
    assert.equal(room.lounge, null);
    assert.ok(tv.calls.includes("stop") && tv.calls.includes("dispose"));
    assert.equal(room.nowPlaying?.videoId, "one", "the song stays on stage");
    assert.deepEqual(room.queue.map((x) => x.videoId), ["two"], "nothing was removed or moved");
    await room.dispose();
  });
});

describe("a song held when the output is stopped", () => {
  it("shows as paused, and starts by itself when a cast is paired again", async () => {
    const { room } = castingRoom();
    await room.stopCast();
    assert.equal(room.paused, true, "nothing is playing, so the controls say paused");
    const again = new FakeTv(`tv-${Math.random()}`);
    room["cast"]["startCast"](again);
    assert.equal(room.paused, false, "the new output starts it");
    assert.ok(again.calls.includes("play"));
    await room.dispose();
  });

  it("stays paused when someone resumes it by hand before an output arrives, and a later output does not change that", async () => {
    const { room } = castingRoom();
    await room.stopCast();
    room.resume();
    assert.equal(room.paused, false);
    room.pause();
    const again = new FakeTv(`tv-${Math.random()}`);
    room["cast"]["startCast"](again);
    assert.equal(room.paused, true, "a deliberate pause is not undone by a new cast");
    await room.dispose();
  });

  it("is held when the cast is lost too", async () => {
    const { room, tv } = castingRoom();
    tv.emit("lost");
    await new Promise((r) => setImmediate(r));
    assert.equal(room.paused, true);
    await room.dispose();
  });
});

describe("stopping while already paused", () => {
  it("does not take over a pause the host chose: the next output leaves it paused", async () => {
    const { room } = castingRoom();
    room.paused = true; // the host paused before stopping
    await room.stopCast();
    const again = new FakeTv(`tv-${Math.random()}`);
    room["cast"]["startCast"](again);
    assert.equal(room.paused, true);
    await room.dispose();
  });
});
