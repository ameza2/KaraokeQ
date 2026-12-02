import { blockMessage } from "../blocklist.ts";
import type { SocketContext } from "./context.ts";

/** Host hand-over and claim, room settings, and the YouTube cast pairing. */
export function hostHandlers({ socket, room, singerId, hostRoom, blocklist, address }: SocketContext) {
  socket.on("host:transfer", ({ singerId: to }, ack) => {
    const r = hostRoom();
    if (!r) return ack({ ok: false, error: "Only the host can do that." });
    const target = r.singers.get(String(to));
    if (!target || target.screen || target.sockets.size === 0) return ack({ ok: false, error: "That person isn't connected right now." });
    // (when the screen moves host away from someone, assignHost tells them who has it now)
    if (!r.assignHost(target.id, singerId())) return ack({ ok: false, error: "Couldn't hand over host." });
    ack({ ok: true });
  });

  // Any singer, once the host has been away long enough.
  socket.on("host:claim", (ack) => {
    const r = room();
    const id = singerId();
    if (!r || !id) return ack({ ok: false, error: "Join the room first." });
    if (!r.claimHost(id)) return ack({ ok: false, error: "The host is connected, or hasn't been away long enough." });
    ack({ ok: true });
  });

  socket.on("settings:update", (patch) => hostRoom()?.updateSettings(patch ?? {}));

  socket.on("cast:pair", async ({ code }, ack) => {
    const r = hostRoom();
    if (!r) return ack({ ok: false, error: "Only the host can do that." });
    // Every code YouTube refuses counts as a wrong guess: 5 in a row is a 5-minute timeout for this device
    // (never a block for good, see Blocklist `timeoutOnly`). A code that is not even 12 digits never
    // reaches YouTube, so it costs nothing and is not counted.
    const locked = blocklist.status("cast", address());
    if (locked.blocked) return ack({ ok: false, error: blockMessage(locked) });
    const result = await r.pairCast(String(code ?? ""));
    if ("error" in result) {
      if (!result.rejected) return ack({ ok: false, error: result.error });
      const after = blocklist.fail("cast", address());
      return ack({ ok: false, error: after.blocked ? blockMessage(after) : result.error });
    }
    blocklist.succeed("cast", address());
    ack({ ok: true, name: result.name });
  });
  // The host (or the room's screen) reads the code to type on another screen.
  socket.on("screen:code", (ack) => {
    const r = hostRoom();
    if (!r) return ack({ ok: false, error: "Only the host can do that." });
    ack({ ok: true, screenCode: r.screenCode });
  });

  socket.on("cast:unpair", () => void hostRoom()?.stopCast());
  socket.on("screen:stop", () => void hostRoom()?.stopScreens("The host stopped this screen.", "the host"));

  // The screen the cast replaced is no longer the active screen, so it proves itself with the screen
  // code (or host token) the way `screen:join` does; a wrong code counts against the device.
  socket.on("cast:stop", async ({ screenCode, hostToken }, ack) => {
    const r = room();
    if (!r) return ack({ ok: false, error: "Join the room first." });
    if (!r.lounge) return ack({ ok: false, error: "No YouTube cast is paired." });
    if (!hostRoom()) {
      if (!r.hostId && !r.everHadScreen) return ack({ ok: false, error: "Only the host or the screen can stop the cast." }); // an unclaimed room has no one to ask
      const locked = blocklist.status("screen", address());
      if (locked.blocked) return ack({ ok: false, error: blockMessage(locked) });
      if (!r.screenAllowed({ screenCode, hostToken })) {
        const after = blocklist.fail("screen", address());
        return ack({ ok: false, error: after.blocked ? blockMessage(after) : "Only the host or the screen can stop the cast." });
      }
    }
    await r.stopCast();
    ack({ ok: true });
  });
}
