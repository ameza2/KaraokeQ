import { LIMITS, cleanName } from "@karaoke/shared";
import { Room } from "../rooms/index.ts";
import type { SocketContext } from "./context.ts";

/** Joining a room, renaming, leaving. */
export function roomHandlers({ socket, roomForCode, closeOtherRooms, room, leave, blocklist }: SocketContext) {
  socket.on("room:join", ({ code, singerId, name, hostToken, asScreen }, ack) => {
    const found = roomForCode(code);
    if ("error" in found) return ack({ ok: false, error: found.error });
    const r = found.room;
    const displayName = cleanName(name);
    if (!displayName || !singerId) return ack({ ok: false, error: "Enter a name to join." });

    const id = String(singerId).slice(0, LIMITS.singerId);
    if (!r.singers.has(id) && r.singers.size >= Room.MAX_SINGERS) return ack({ ok: false, error: "This room is full." });
    closeOtherRooms(r.code);
    // one room per socket: leaving the old one keeps it from showing this person online forever
    if (socket.data.code && socket.data.code !== r.code) leave();
    const screen = !!asScreen;
    const { isHost, claimed } = r.admit(id, { hostToken, screen });

    socket.data = { code: r.code, singerId: id };
    socket.join([r.channel, r.singerChannel(id)]);
    if (!r.singers.get(id)?.sockets.size) r.say(`${screen ? "screen device" : "singer"} joined: ${displayName}${isHost ? " (host)" : ""}`);
    r.upsertSinger(id, displayName, socket.id, screen);
    blocklist.devices.join(socket.id, { name: displayName, singerId: id, code: r.code, role: screen ? "screen" : isHost ? "host" : "singer" });
    ack({ ok: true, state: r.state(), isHost, ...(claimed ? { hostToken: r.hostToken } : {}) });
    if (claimed) socket.emit("notice", { level: "info", message: "You're the host of this room." });
    if (r.progress) socket.emit("playback:progress", r.progress);
    r.broadcast();
  });

  socket.on("singer:rename", ({ name }) => {
    const r = room();
    const clean = cleanName(name);
    if (!r || !clean || !socket.data.singerId) return;
    r.upsertSinger(socket.data.singerId, clean, socket.id);
    r.broadcast();
  });

  socket.on("disconnect", () => {
    const r = room();
    if (!r) return;
    r.disconnect(socket.id);
    r.broadcast();
  });
}
