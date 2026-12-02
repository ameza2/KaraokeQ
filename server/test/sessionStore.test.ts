import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionStore } from "../src/admin/sessions.ts";

const who = { username: "Administrator", mustChangePassword: false };

describe("SessionStore", () => {
  it("finds a session by its token and forgets it when revoked", () => {
    const s = new SessionStore();
    const token = s.issue(who);
    assert.equal(s.get(token)?.username, "Administrator");
    s.revoke(token);
    assert.equal(s.get(token), undefined);
    assert.equal(s.get(undefined), undefined);
  });

  it("ends the oldest sign-in of an account once it holds too many, and leaves other accounts alone", () => {
    const s = new SessionStore(1e9, 3);
    const other = s.issue({ username: "Other", mustChangePassword: false });
    const tokens = Array.from({ length: 5 }, () => s.issue(who));
    assert.equal(s.get(tokens[0]), undefined);
    assert.equal(s.get(tokens[1]), undefined);
    for (const t of tokens.slice(2)) assert.ok(s.get(t), "the three newest remain");
    assert.ok(s.get(other));
    assert.equal(s.size, 4);
  });

  it("does not serve an expired session, and revokeAll signs everyone out", async () => {
    const s = new SessionStore(5, 20);
    const token = s.issue(who);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(s.get(token), undefined);
    const fresh = new SessionStore();
    const a = fresh.issue(who);
    fresh.revokeAll();
    assert.equal(fresh.get(a), undefined);
  });
});
