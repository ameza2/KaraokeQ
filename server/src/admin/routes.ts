import os from "node:os";
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { Server } from "socket.io";
import type { AdminRoomReport, AdminRoomSummary, BlocklistReport, DevicesReport, AdminSession, AdminStats, MetricHistory } from "@karaoke/shared";
import type { Logger } from "../logger.ts";
import type { PlayLog } from "../playLog.ts";
import type { Room, RoomRegistry } from "../rooms/index.ts";
import { isTheme, type SiteSettings } from "../siteSettings.ts";
import { castLog } from "../playback/lounge.ts";
import { AdminAuth } from "./credentials.ts";
import { SESSION_MS, SessionStore, type Session } from "./sessions.ts";
import type { Metrics } from "../metrics.ts";
import { blockMessage, deviceKey, type Blocklist } from "../blocklist.ts";

/**
 * Everything under /api/admin. Every route except login/session/logout needs a
 * valid session cookie, and a session that is still on the default password can
 * only change the password.
 *
 * Sessions live in memory (a restart signs the admin out). The cookie is
 * HttpOnly + SameSite=Strict, so page scripts can't read it and other sites
 * can't use it.
 */
const COOKIE = "karaoke_admin";
export interface AdminDeps {
  io: Server;
  rooms: RoomRegistry;
  playLog: PlayLog;
  auth: AdminAuth;
  settings: SiteSettings;
  logger: Logger;
  metrics: Metrics;
  blocklist: Blocklist;
  dataDir: string;
}

export function adminRouter({ io, rooms, playLog, auth, settings, logger, metrics, blocklist, dataDir }: AdminDeps): Router {
  const router = Router();
  const sessions = new SessionStore();
  const startedAt = Date.now();

  const tokenOf = (req: Request) => {
    const header = req.headers.cookie ?? "";
    for (const part of header.split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === COOKIE) return v.join("=");
    }
    return undefined;
  };
  const sessionOf = (req: Request) => sessions.get(tokenOf(req));
  // Secure when the request came in over HTTPS (req.secure follows X-Forwarded-Proto once KARAOKE_TRUST_PROXY is set), so the cookie never travels over plain HTTP.
  const setCookie = (req: Request, res: Response, token: string, maxAgeSec: number) =>
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${req.secure ? "; Secure" : ""}`);

  const who = (req: Request) => req.ip ?? "?";

  // ----- sign-in -----

  /**
   * One password attempt, counted by the blocklist: 5 wrong in a row ban the device for 5 minutes,
   * 10 for good. A device that keeps guessing is refused before any password work is done. When the
   * attempt fails this has already answered; the caller only carries on when `ok` is true.
   */
  const attempt = async (req: Request, res: Response, username: string, password: string, wrong: { status: 400 | 401; error: string; log?: string }) => {
    const locked = blocklist.status("login", req.ip);
    if (locked.blocked) {
      res.status(429).json({ error: blockMessage(locked) });
      return { ok: false as const };
    }
    const result = await auth.verify(username, password);
    if (!result) {
      if (wrong.log) console.warn(wrong.log);
      const after = blocklist.fail("login", req.ip);
      res.status(after.blocked ? 429 : wrong.status).json({ error: after.blocked ? blockMessage(after) : wrong.error });
      return { ok: false as const };
    }
    blocklist.succeed("login", req.ip);
    return { ok: true as const, result };
  };

  router.post("/login", async (req, res) => {
    const username = String(req.body?.username ?? "").slice(0, 100);
    const password = String(req.body?.password ?? "").slice(0, 200);
    let tried: Awaited<ReturnType<typeof attempt>>;
    try {
      tried = await attempt(req, res, username, password, { status: 401, error: "Wrong username or password.", log: `admin: failed sign-in from ${who(req)}` });
    } catch (e) {
      console.error("admin: login unavailable:", (e as Error).message);
      return void res.status(500).json({ error: (e as Error).message });
    }
    if (!tried.ok) return;
    const { result } = tried;
    setCookie(req, res, sessions.issue(result), SESSION_MS / 1000);
    console.log(`admin: ${result.username} signed in from ${who(req)}${result.mustChangePassword ? " (default password: change required)" : ""}`);
    res.json({ authenticated: true, ...result, adminTheme: settings.adminTheme } satisfies AdminSession);
  });

  router.get("/session", (req, res) => {
    const s = sessionOf(req);
    const adminTheme = settings.adminTheme; // the sign-in form wears it too
    res.json((s ? { authenticated: true, username: s.username, mustChangePassword: s.mustChangePassword, adminTheme } : { authenticated: false, adminTheme }) satisfies AdminSession);
  });

  router.post("/logout", (req, res) => {
    const token = tokenOf(req);
    if (token) sessions.revoke(token);
    setCookie(req, res, "", 0);
    res.json({ ok: true });
  });

  // ----- everything below needs a session -----

  const requireSession = (req: Request, res: Response, next: NextFunction) => {
    const s = sessionOf(req);
    if (!s) return void res.status(401).json({ error: "Sign in first." });
    res.locals.session = s;
    next();
  };
  router.use(requireSession);

  router.post("/password", async (req, res) => {
    const s = res.locals.session as Session;
    const current = String(req.body?.current ?? "");
    const next = String(req.body?.next ?? "");
    // Guessing the current password from a stolen session counts like a wrong sign-in.
    const tried = await attempt(req, res, s.username, current, { status: 400, error: "The current password is wrong." });
    if (!tried.ok) return;
    const problem = AdminAuth.passwordProblem(next);
    if (problem) return void res.status(400).json({ error: problem });
    if (next === current) return void res.status(400).json({ error: "The new password must be different." });
    await auth.setPassword(s.username, next);
    // Every session is signed out, and this one carries on under a new token, so a token that leaked earlier is dead.
    sessions.revokeAll();
    setCookie(req, res, sessions.issue({ username: s.username, mustChangePassword: false }), SESSION_MS / 1000);
    console.log(`admin: password changed by ${s.username}`);
    res.json({ ok: true });
  });

  // On the default password nothing else is available.
  router.use((_req, res, next) => {
    if ((res.locals.session as Session).mustChangePassword) return void res.status(403).json({ error: "Change the default password first.", mustChangePassword: true });
    next();
  });

  // ----- rooms -----

  const report = (r: Room): AdminRoomReport => {
    const state = r.state();
    const screenSocket = [...r.screens].map((id) => io.sockets.sockets.get(id)).find(Boolean);
    return {
      code: r.code,
      id: r.id,
      createdAt: r.createdAt,
      lastActive: r.lastActive,
      playCount: r.playCount,
      hostId: r.hostId,
      hostName: r.singers.get(r.hostId ?? "")?.name ?? null,
      screenConnected: r.screens.size > 0,
      screenCode: r.screenCode,
      screenHost: (screenSocket?.data as { host?: string } | undefined)?.host ?? null,
      cast: state.cast,
      paused: r.paused,
      settings: r.settings,
      nowPlaying: r.nowPlaying,
      queue: r.queue,
      history: r.history,
      singers: state.singers,
    };
  };

  /** A route for one live room: answers 404 itself when the code is not one. (Not router.param: /logs/:code must work for closed rooms.) */
  const withRoom = (handler: (room: Room, req: Request, res: Response) => unknown): RequestHandler => async (req, res, next) => {
    const room = rooms.get(String(req.params.code));
    if (!room) return void res.status(404).json({ error: "No such room." });
    try {
      await handler(room, req, res);
    } catch (e) {
      next(e);
    }
  };

  const summary = (r: Room): AdminRoomSummary => {
    const people = [...r.singers.values()].filter((s) => !s.screen);
    return {
      code: r.code,
      id: r.id,
      createdAt: r.createdAt,
      hostName: r.singers.get(r.hostId ?? "")?.name ?? null,
      singers: people.length,
      singersOnline: people.filter((s) => s.sockets.size > 0).length,
      queueLength: r.queue.length,
      screenConnected: r.screens.size > 0,
    };
  };

  /** The search box on the Rooms tab: the room code, anyone in the room, or a song on stage or in the queue. */
  const roomMatches = (r: Room, q: string) =>
    r.code.toLowerCase().includes(q) ||
    [...r.singers.values()].some((s) => s.name.toLowerCase().includes(q)) ||
    [r.nowPlaying, ...r.queue].some((x) => x?.title.toLowerCase().includes(q));

  // The list is polled every few seconds, so it carries a summary per room, not queues and histories.
  router.get("/rooms", (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase().slice(0, 60) : "";
    const all = rooms.list();
    const online = all.reduce((n, r) => n + [...r.singers.values()].filter((s) => !s.screen && s.sockets.size > 0).length, 0);
    res.json({ now: Date.now(), total: all.length, online, rooms: all.filter((r) => !q || roomMatches(r, q)).map(summary) });
  });

  // The full report of one room, for the row that is open.
  router.get("/rooms/:code", withRoom((room, _req, res) => {
    res.json({ now: Date.now(), room: report(room) });
  }));

  router.post("/rooms", (_req, res) => {
    const room = rooms.create();
    if (!room) return void res.status(409).json({ error: "The server already has the maximum number of rooms." });
    room.say("created from the admin page");
    res.json({ room: report(room) });
  });

  router.delete("/rooms/:code", async (req, res) => {
    const ok = await rooms.delete(req.params.code, "This room was closed by the admin.");
    if (!ok) return void res.status(404).json({ error: "No such room." });
    res.json({ ok: true });
  });

  router.post("/rooms/:code/host", withRoom((room, req, res) => {
    const target = room.singers.get(String(req.body?.singerId ?? ""));
    if (!target || target.screen) return void res.status(400).json({ error: "Pick a singer in this room." });
    if (target.id === room.hostId) return void res.status(400).json({ error: `${target.name} is already the host.` });
    if (!room.assignHost(target.id)) return void res.status(400).json({ error: "Couldn't assign host." });
    res.json({ room: report(room) });
  }));

  // Pair a room with a YouTube link code, or stop casting (the same paths as the host's menu).
  router.post("/rooms/:code/cast", withRoom(async (room, req, res) => {
    const result = await room.pairCast(String(req.body?.code ?? ""));
    if ("error" in result) return void res.status(400).json({ error: result.error });
    res.json({ room: report(room) });
  }));

  router.delete("/rooms/:code/cast", withRoom(async (room, _req, res) => {
    if (!room.lounge) return void res.status(400).json({ error: "No YouTube cast is paired." });
    await room.useScreen("The admin stopped the YouTube cast.");
    res.json({ room: report(room) });
  }));

  // Screen: a new code for screens that join later, or hang up the screen that is playing now.
  router.post("/rooms/:code/screen-code", withRoom((room, _req, res) => {
    room.resetScreenCode();
    res.json({ room: report(room) });
  }));

  router.delete("/rooms/:code/screen", withRoom((room, _req, res) => {
    if (room.stopScreens("The admin stopped this screen.") === 0) return void res.status(400).json({ error: "No screen is connected." });
    res.json({ room: report(room) });
  }));

  // The same settings the room's host has: everyone-can-control, fair queue, colour preset.
  router.put("/rooms/:code/settings", withRoom((room, req, res) => {
    const { openControls, fairQueue, theme } = req.body ?? {};
    if (theme !== undefined && !isTheme(theme)) return void res.status(400).json({ error: "Unknown colour preset." });
    if ([openControls, fairQueue].some((v) => v !== undefined && typeof v !== "boolean")) return void res.status(400).json({ error: "Settings are on or off." });
    room.updateSettings({ openControls, fairQueue, theme });
    res.json({ room: report(room) });
  }));

  // Every song played in the room (the report's `history` is only the last 30).
  router.get("/rooms/:code/plays", withRoom(async (room, _req, res) => {
    res.json({ plays: await playLog.plays(room.id) });
  }));

  // ----- blocked devices -----

  const temporaryReport = () => blocklist.temporary().map((t) => ({ address: t.key, scope: t.scope, fails: t.fails, retryAfterMs: t.retryAfterMs }));
  const blocklistReport = (req: Request): BlocklistReport => ({
    yourAddress: deviceKey(req.ip),
    permanent: blocklist.list().map((e) => ({ address: e.key, since: e.since, scope: e.scope })),
    temporary: temporaryReport(),
  });
  const ADDRESS = /^[0-9a-f:.]{2,45}$/i;

  router.get("/blocklist", (req, res) => void res.json(blocklistReport(req)));

  // Everything remembered about devices: who is blocked, timeouts, who is connected, who was seen lately.
  router.get("/devices", (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 60) : "";
    res.json({
      yourAddress: deviceKey(req.ip),
      total: blocklist.devices.size,
      blocked: blocklist.devices.blocked(),
      temporary: temporaryReport(),
      active: blocklist.devices.active(),
      recent: blocklist.devices.recent(50, q),
    } satisfies DevicesReport);
  });

  router.put("/devices/:address/note", (req, res) => {
    const address = deviceKey(String(req.params.address));
    if (!blocklist.devices.setNote(address, String(req.body?.note ?? ""))) return void res.status(404).json({ error: "No such device." });
    res.json({ ok: true });
  });

  router.post("/blocklist", (req, res) => {
    const address = deviceKey(String(req.body?.address ?? "").trim());
    if (!ADDRESS.test(address)) return void res.status(400).json({ error: "Enter an IP address, like 192.168.1.20." });
    if (address === deviceKey(req.ip)) return void res.status(400).json({ error: "That is this device. Blocking it would lock you out." });
    if (!blocklist.block(address, "admin", typeof req.body?.note === "string" ? req.body.note : undefined)) return void res.status(409).json({ error: "That device is already blocked." });
    console.log(`admin: ${address} blocked by ${(res.locals.session as Session).username}`);
    res.json(blocklistReport(req));
  });

  // Lifts a permanent ban, or ends a temporary one early and clears its failure count.
  router.delete("/blocklist/:address", (req, res) => {
    if (!blocklist.unblock(String(req.params.address))) return void res.status(404).json({ error: "That device is not blocked." });
    res.json(blocklistReport(req));
  });

  // ----- appearance -----

  // Colour preset of the admin pages only (rooms have their own, in their settings).
  router.put("/theme", async (req, res) => {
    const theme = req.body?.theme;
    if (!isTheme(theme)) return void res.status(400).json({ error: "Unknown colour preset." });
    await settings.setAdminTheme(theme);
    console.log(`admin: admin colour preset set to ${theme}`);
    res.json({ theme });
  });

  // ----- debug -----

  // Log every YouTube cast command and TV event (otherwise only the important ones).
  router.get("/cast-log", (_req, res) => res.json({ verbose: castLog.verbose }));
  router.put("/cast-log", async (req, res) => {
    if (typeof req.body?.verbose !== "boolean") return void res.status(400).json({ error: "verbose must be true or false." });
    castLog.verbose = req.body.verbose;
    await settings.setVerboseCastLog(req.body.verbose);
    console.log(`admin: verbose cast logging ${req.body.verbose ? "on" : "off"}`);
    res.json({ verbose: castLog.verbose });
  });

  let lastCpu = { at: Date.now(), usage: process.cpuUsage() };
  router.get("/stats", async (_req, res) => {
    const now = Date.now();
    const usage = process.cpuUsage();
    const elapsedMs = Math.max(1, now - lastCpu.at);
    const usedMs = (usage.user - lastCpu.usage.user + (usage.system - lastCpu.usage.system)) / 1000;
    // Sample at most once a second so several open admin pages don't shrink the window.
    if (elapsedMs >= 1000) lastCpu = { at: now, usage };
    const mem = process.memoryUsage();
    const live = rooms.list();
    res.json({
      now,
      startedAt,
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      pid: process.pid,
      cpuPercent: Math.round((usedMs / elapsedMs) * 1000) / 10,
      cpuCores: os.cpus().length,
      memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, systemTotal: os.totalmem(), systemFree: os.freemem() },
      sockets: io.engine.clientsCount,
      rooms: live.length,
      singersOnline: live.reduce((n, r) => n + [...r.singers.values()].filter((s) => !s.screen && s.sockets.size > 0).length, 0),
      dataDir,
      logBytes: await logger.totalBytes(),
    } satisfies AdminStats);
  });

  // Performance over time: ?hours=1..168 (7 days is all that's kept).
  router.get("/metrics", (req, res) => {
    const hours = Math.max(1 / 60, Math.min(168, Number(req.query.hours) || 24));
    res.json(metrics.query(hours * 3600e3) satisfies MetricHistory);
  });

  const limitOf = (req: Request) => Math.max(1, Math.min(2000, Number(req.query.limit) || 300));

  router.get("/logs", async (req, res) => {
    // ?day=YYYY-MM-DD shows one day's file; without it, the most recent lines across days
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day ?? "")) ? String(req.query.day) : undefined;
    res.json({
      lines: await logger.tail(null, limitOf(req), day),
      days: await logger.systemDays(),
      rooms: await logger.roomsWithLogs(),
      live: rooms.list().map((r) => r.code),
    });
  });

  router.get("/logs/:code", async (req, res) => {
    const code = String(req.params.code).toUpperCase();
    if (!/^[A-Z2-9]{4}$/.test(code)) return void res.status(400).json({ error: "Bad room code." });
    res.json({ lines: await logger.tail(code, limitOf(req)) });
  });

  return router;
}
