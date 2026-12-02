import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../src/config.ts";

describe("readConfig", () => {
  it("uses the defaults when nothing is set", () => {
    const c = readConfig({});
    assert.equal(c.maxRooms, 200);
    assert.equal(c.hostAwayMs, 5 * 60_000);
    assert.equal(c.broadcastGapMs, 100);
    assert.equal(c.oneRoomPerDevice, true);
    assert.equal(c.blockTempMs, undefined);
    assert.equal(c.metricsIntervalMs, undefined);
    assert.equal(c.rateScale, 1);
  });

  it("takes numbers from the environment", () => {
    const c = readConfig({ KARAOKE_MAX_ROOMS: "5", KARAOKE_HOST_AWAY_MS: "700", KARAOKE_RATE_SCALE: "1000", KARAOKE_BLOCK_TEMP_MS: "50" });
    assert.deepEqual([c.maxRooms, c.hostAwayMs, c.rateScale, c.blockTempMs], [5, 700, 1000, 50]);
  });

  it("falls back on zero, negative, empty and non-numeric values where zero makes no sense", () => {
    for (const bad of ["0", "-3", "", "abc", "NaN"]) assert.equal(readConfig({ KARAOKE_MAX_ROOMS: bad }).maxRooms, 200, `"${bad}"`);
  });

  it("lets the broadcast gap be 0, which turns the merging off", () => {
    assert.equal(readConfig({ KARAOKE_BROADCAST_GAP_MS: "0" }).broadcastGapMs, 0);
    assert.equal(readConfig({ KARAOKE_BROADCAST_GAP_MS: "" }).broadcastGapMs, 100, "empty is not 0");
    assert.equal(readConfig({ KARAOKE_BROADCAST_GAP_MS: "-5" }).broadcastGapMs, 100);
  });

  it("reads the on and off switches the way the old code did", () => {
    assert.equal(readConfig({ KARAOKE_ONE_ROOM_PER_DEVICE: "0" }).oneRoomPerDevice, false);
    assert.equal(readConfig({ KARAOKE_ONE_ROOM_PER_DEVICE: "1" }).oneRoomPerDevice, true);
    assert.equal(readConfig({ KARAOKE_CSP_ENFORCE: "1" }).cspEnforce, true);
    assert.equal(readConfig({ KARAOKE_CSP_ENFORCE: "true" }).cspEnforce, false, "only 1 enforces, as before");
    assert.equal(readConfig({ KARAOKE_FAKE_YOUTUBE: "1" }).fakeYoutube, true);
  });
});
