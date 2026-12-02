import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ChunkParser } from "../src/playback/lounge.ts";

describe("ChunkParser", () => {
  it("reads chunks that arrive in pieces", () => {
    const p = new ChunkParser();
    const body = JSON.stringify([[1, ["c", "sid"]]]);
    const text = `${body.length}\n${body}`;
    assert.deepEqual(p.push(text.slice(0, 7)), []);
    assert.deepEqual(p.push(text.slice(7)), [[1, ["c", "sid"]]]);
  });

  it("drops a damaged or absurd length header instead of waiting for it for ever", () => {
    const p = new ChunkParser();
    assert.deepEqual(p.push("999999999\nnever coming"), []);
    const body = JSON.stringify([[2, ["S", "g"]]]);
    assert.deepEqual(p.push(`${body.length}\n${body}`), [[2, ["S", "g"]]], "and it carries on with the next chunk");
  });
});
