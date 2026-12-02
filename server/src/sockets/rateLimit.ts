import { deviceKey } from "../blocklist.ts";
import { bucketLimiter, rateLimiter, scaled } from "../limits.ts";
import { socketAddress } from "../net.ts";
import type { AppSocket, IO } from "./context.ts";
import { config } from "../config.ts";

const BURST = 60; // events a socket may send at once
const PER_SECOND = 20; // sustained rate after that

/** All the sockets of one device share this on top of their own, so opening more sockets buys nothing. */
const addressBudget = bucketLimiter(scaled(400), scaled(100));

/**
 * Events that cost more than their size suggests (a join broadcasts to the room and writes the room
 * log, a pairing calls YouTube, ...) get their own budget per minute for the whole device. Normal
 * use is far below these; a party of guests that share one address (NAT) is the case they are sized for.
 */
const PER_MINUTE: Record<string, number> = {
  "room:join": 60,
  "screen:join": 20,
  "screen:code": 20,
  "singer:rename": 30,
  "settings:update": 40,
  "host:transfer": 20,
  "host:claim": 20,
  "cast:pair": 6, // each valid-looking code is a call to YouTube from this server's address
  "cast:unpair": 10,
  "cast:stop": 10,
  "screen:stop": 10,
  "history:get": 60,
  "history:replay": 30,
  "queue:add": 60,
  "queue:remove": 60,
  "queue:move": 240, // a drag-reorder sends a handful of moves
  "playback:skip": 120,
  "playback:rewind": 120,
  "playback:pause": 120,
  "playback:resume": 120,
  "playback:seek": 240, // scrubbing the seek bar
};
const perEvent = new Map(Object.entries(PER_MINUTE).map(([event, n]) => [event, rateLimiter(scaled(n), 60e3)]));

/**
 * Three layers, so one misbehaving client can't make the server broadcast room state in a loop:
 *  1. a token bucket per socket (60 at once, then 20 a second);
 *  2. a token bucket per device (all its sockets together);
 *  3. a per-minute budget per device for the expensive events above.
 * Events over a limit are dropped, and an event that expects an answer gets an error back so its
 * caller doesn't wait forever. Normal use is far below all of them (a screen reports about once a second).
 */
export function limitSocketEvents(socket: AppSocket) {
  const device = deviceKey(socketAddress(socket));
  let tokens = BURST;
  let last = Date.now();
  let warned = false;
  socket.use((packet, next) => {
    const now = Date.now();
    tokens = Math.min(BURST, tokens + ((now - last) / 1000) * PER_SECOND);
    last = now;
    const event = String(packet[0]);
    const allowed = tokens >= 1 && addressBudget(device) && (perEvent.get(event)?.(device) ?? true);
    if (allowed) {
      tokens -= 1;
      return next();
    }
    if (!warned) {
      warned = true;
      console.warn(`socket ${socket.id} (${device}) is sending too fast (${event}); dropping events`);
    }
    const ack = packet[packet.length - 1];
    if (typeof ack === "function") ack({ ok: false, error: "Slow down, too many requests." });
  });
}

/**
 * Caps how many sockets one device holds open and how fast it can open them. Register it after any
 * middleware that can refuse the connection, so a refused handshake is never counted.
 */
export function limitConnections(io: IO) {
  const maxOpen = config.maxSocketsPerAddress;
  const open = new Map<string, number>();
  const opened = rateLimiter(scaled(240), 60e3);
  io.use((socket, next) => {
    const device = deviceKey(socketAddress(socket));
    if (!opened(device)) return next(new Error("Too many connections from this device. Wait a minute."));
    const count = open.get(device) ?? 0;
    if (count >= maxOpen) return next(new Error("Too many open connections from this device."));
    open.set(device, count + 1);
    socket.on("disconnect", () => {
      const left = (open.get(device) ?? 1) - 1;
      if (left > 0) open.set(device, left);
      else open.delete(device);
    });
    next();
  });
}
