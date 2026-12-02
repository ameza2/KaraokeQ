import type { Express, Request, Response } from "express";
import { blockMessage, deviceKey, type Blocklist } from "../blocklist.ts";
import type { ApiError, CreateRoomResponse, RoomExistsResponse, SearchPage, ServerInfo, SuggestResponse } from "@karaoke/shared";
import QRCode from "qrcode";
import { RoomRegistry } from "../rooms/index.ts";
import { rateLimiter, scaled } from "../limits.ts";
import { getShareHost, lanIps } from "../net.ts";
import { SearchBusyError, searchVideos, suggest } from "../search.ts";
import { config } from "../config.ts";

/** The public (no sign-in) HTTP API: rooms, search, QR codes and network info. */
export function publicRoutes(app: Express, { rooms, blocklist }: { rooms: RoomRegistry; blocklist: Blocklist }) {
  /** Looking a code up (a miss also counts against the lockout below; this caps the plain request rate). */
  const lookupLimit = rateLimiter(scaled(120), 60e3);
  /** The room for a code, or null after answering. A device that keeps guessing codes is locked out. */
  const roomForCode = (req: Request, res: Response, miss: (res: Response) => void) => {
    if (!lookupLimit(deviceKey(req.ip))) return void res.status(429).json({ error: "Slow down, too many requests." } satisfies ApiError);
    const locked = blocklist.status("code", req.ip);
    if (locked.blocked) return void res.status(429).json({ error: blockMessage(locked) } satisfies ApiError);
    const room = rooms.get(String(req.params.code));
    if (room) return room;
    const after = blocklist.fail("code", req.ip);
    if (after.blocked) return void res.status(429).json({ error: blockMessage(after) } satisfies ApiError);
    miss(res);
    return null;
  };

  // by: "client" → the creator gets the host token.
  // by: "screen" → a screen created it; no token. Either way, a room without a host
  // gives host to the first person who joins.
  const createLimit = rateLimiter(config.roomCreatePerMin, 60e3); // rooms per minute per address
  app.post("/api/rooms", (req, res) => {
    const device = deviceKey(req.ip);
    if (!createLimit(device)) return void res.status(429).json({ error: "Too many rooms created, wait a minute." } satisfies ApiError);
    // One device can't fill the server: past its share, it has to reuse or wait for its old rooms to expire.
    if (rooms.roomsCreatedBy(device) >= RoomRegistry.MAX_ROOMS_PER_DEVICE)
      return void res.status(429).json({ error: "This device already has several rooms open. Reuse one, or wait for the old ones to expire." } satisfies ApiError);
    const byScreen = req.body?.by === "screen";
    const room = rooms.create(device);
    if (!room) return void res.status(503).json({ error: "This server has too many rooms open right now." } satisfies ApiError);
    res.json((byScreen ? { code: room.code } : { code: room.code, hostToken: room.hostToken }) satisfies CreateRoomResponse);
  });

  app.get("/api/rooms/:code", (req, res) => {
    const room = roomForCode(req, res, (r) => void r.json({ exists: false } satisfies RoomExistsResponse));
    if (room) res.json({ exists: true } satisfies RoomExistsResponse);
  });

  const searchLimit = rateLimiter(scaled(30), 60e3); // paging counts too
  app.get("/api/search", async (req, res) => {
    if (!searchLimit(deviceKey(req.ip))) return void res.status(429).json({ error: "Slow down — too many searches." } satisfies ApiError);
    try {
      // Filter by what the room's current output can play (default: web player).
      const room = rooms.get(String(req.query.room ?? ""));
      const playableOnly = (room?.mode ?? "screen") === "screen";
      res.json((await searchVideos(String(req.query.q ?? ""), Number(req.query.page ?? 0), Number(req.query.pageSize ?? 25), playableOnly, deviceKey(req.ip))) satisfies SearchPage);
    } catch (err) {
      if (err instanceof SearchBusyError) return void res.status(503).json({ error: err.message } satisfies ApiError);
      console.error("search failed:", err);
      res.status(502).json({ error: "Search is temporarily unavailable. Try again in a moment." } satisfies ApiError);
    }
  });

  const suggestLimit = rateLimiter(scaled(60), 60e3);
  app.get("/api/suggest", async (req, res) => {
    if (!suggestLimit(deviceKey(req.ip))) return void res.json({ suggestions: [] } satisfies SuggestResponse);
    try {
      res.json({ suggestions: await suggest(String(req.query.q ?? "")) } satisfies SuggestResponse);
    } catch {
      res.json({ suggestions: [] } satisfies SuggestResponse);
    }
  });

  // How other devices should reach us: a hostname when one works (see net.ts), else LAN IPs.
  const infoLimit = rateLimiter(scaled(120), 60e3);
  app.get("/api/info", (req, res) => {
    if (!infoLimit(deviceKey(req.ip))) return void res.status(429).json({ error: "Slow down, too many requests." } satisfies ApiError);
    res.json({ lanIps: lanIps(), shareHost: getShareHost() } satisfies ServerInfo);
  });

  const qrLimit = rateLimiter(scaled(60), 60e3); // each one renders an image
  app.get("/api/qr", async (req, res) => {
    if (!qrLimit(deviceKey(req.ip))) return void res.status(429).end();
    const url = String(req.query.url ?? "");
    if (!/^https?:\/\//.test(url) || url.length > 300) return void res.status(400).end();
    const svg = await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(svg);
  });
}
