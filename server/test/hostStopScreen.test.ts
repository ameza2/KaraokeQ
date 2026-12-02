import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client, createRoom, startServer, until, type TestServer } from "./harness.ts";

let server: TestServer;
before(async () => void (server = await startServer()));
after(async () => void (await server.stop()));

describe("screen:stop", () => {
  it("lets the host hang up the screen, which is told why, and leaves the queue on hold", async () => {
    const { code, hostToken } = await createRoom(server.url);
    const host = new Client(server.url, "host-1");
    await host.join(code, hostToken);
    await host.add({ videoId: "abcdefghijk", title: "A song", channel: "c", duration: "3:00" });
    const tv = new Client(server.url, "tv-1");
    await tv.joinScreen(code);
    await host.waitState((s) => s.screens === 1);
    let told = "";
    tv.socket.on("room:closed", (c) => (told = c.message));

    host.emit("screen:stop");
    await until(() => !tv.socket.connected, "the screen to be hung up");
    await host.waitState((s) => s.screens === 0);
    assert.match(told, /host stopped/);
    assert.equal(host.state?.nowPlaying?.title, "A song", "the song stays on stage");
    host.close();
  });

  it("is ignored from a guest who is not the host or the screen", async () => {
    const { code, hostToken } = await createRoom(server.url);
    const host = new Client(server.url, "host-2");
    await host.join(code, hostToken);
    const tv = new Client(server.url, "tv-2");
    await tv.joinScreen(code);
    const guest = new Client(server.url, "guest-2");
    await guest.join(code);
    await host.waitState((s) => s.screens === 1);

    guest.emit("screen:stop");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(tv.socket.connected, true);
    assert.equal(host.state?.screens, 1);
    for (const c of [host, tv, guest]) c.close();
  });
});

describe("a song held after the screen is stopped", () => {
  it("shows as paused, then plays by itself when a screen joins", async () => {
    const { code, hostToken } = await createRoom(server.url);
    const host = new Client(server.url, "host-3");
    await host.join(code, hostToken);
    await host.add({ videoId: "abcdefghijk", title: "Held song", channel: "c", duration: "3:00" });
    const tv = new Client(server.url, "tv-3");
    await tv.joinScreen(code);
    await host.waitState((s) => s.screens === 1);

    host.emit("screen:stop");
    await host.waitState((s) => s.screens === 0 && s.paused);
    assert.equal(host.state?.nowPlaying?.title, "Held song");

    const next = new Client(server.url, "tv-4");
    await next.joinScreen(code);
    await host.waitState((s) => s.screens === 1 && !s.paused);
    const cmd = next.commands.at(-1) as { action: string; paused: boolean };
    assert.equal(cmd.action, "play");
    assert.equal(cmd.paused, false, "the new screen is told to play, not to cue it paused");
    for (const c of [host, tv, next]) c.close();
  });
});

describe("a screen stopping itself", () => {
  it("pauses the song and holds it, which the next screen then plays", async () => {
    const { code, hostToken } = await createRoom(server.url);
    const host = new Client(server.url, "host-5");
    await host.join(code, hostToken);
    await host.add({ videoId: "abcdefghijk", title: "On stage", channel: "c", duration: "3:00" });
    // a screen device is two sockets with one id: the screen role and its room page
    const page = new Client(server.url, "screen-dev");
    await page.join(code, undefined, true);
    const screen = new Client(server.url, "screen-dev");
    await screen.joinScreen(code);
    await host.waitState((s) => s.screens === 1);

    page.emit("screen:stop"); // what "Stop this screen" sends from the page
    await until(() => !screen.socket.connected, "the screen to be hung up");
    await host.waitState((s) => s.screens === 0 && s.paused);
    assert.equal(host.state?.nowPlaying?.title, "On stage");

    const next = new Client(server.url, "screen-dev-2");
    await next.joinScreen(code);
    await host.waitState((s) => s.screens === 1 && !s.paused);
    for (const c of [host, page, screen, next]) c.close();
  });
});
