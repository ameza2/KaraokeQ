/**
 * Every tunable that comes from an environment variable and is a plain number or flag, read once
 * when the server starts. The test harness starts the server as a child process with these set,
 * so nothing here has to be changed while running. Anything with its own parsing rules stays with
 * its module: `PORT` (index.ts), `KARAOKE_DATA_DIR` (playLog.ts), `KARAOKE_HOST` and
 * `KARAOKE_TRUST_PROXY` (net.ts). The full list, with what each is for, is CONTEXT.md §2.
 */

/** A positive number from the environment; anything missing, zero, negative or not a number is the default. */
const positive = (env: Env, name: string, fallback: number): number => {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** A number from the environment where 0 is a real answer (it turns something off). */
const nonNegative = (env: Env, name: string, fallback: number): number => {
  const raw = env[name];
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

type Env = Record<string, string | undefined>;

export const readConfig = (env: Env = process.env) => ({
  // rooms
  maxRooms: positive(env, "KARAOKE_MAX_ROOMS", 200),
  maxRoomsPerDevice: positive(env, "KARAOKE_MAX_ROOMS_PER_ADDRESS", 10),
  /** How long the host must be fully disconnected before anyone may claim host. */
  hostAwayMs: positive(env, "KARAOKE_HOST_AWAY_MS", 5 * 60_000),
  /** How long a room may be without a screen before its song is shown as paused and held. */
  screenGraceMs: positive(env, "KARAOKE_SCREEN_GRACE_MS", 10_000),
  /** After a `room:state` goes out, changes within this gap go out as one more (0 = every change at once). */
  broadcastGapMs: nonNegative(env, "KARAOKE_BROADCAST_GAP_MS", 100),
  oneRoomPerDevice: env.KARAOKE_ONE_ROOM_PER_DEVICE !== "0",

  // devices and limits
  maxDevices: positive(env, "KARAOKE_MAX_DEVICES", 5000),
  roomCreatePerMin: positive(env, "KARAOKE_ROOM_CREATE_PER_MIN", 20),
  maxSocketsPerAddress: positive(env, "KARAOKE_MAX_SOCKETS_PER_ADDRESS", 60),
  /** Multiplies every limit built with `scaled()` (the test harness raises it). */
  rateScale: positive(env, "KARAOKE_RATE_SCALE", 1),
  /** Shortens the 5-minute timeout, for tests. Undefined = the normal length. */
  blockTempMs: positive(env, "KARAOKE_BLOCK_TEMP_MS", 0) || undefined,

  // search
  ytBudgetPerMin: positive(env, "KARAOKE_YT_BUDGET_PER_MIN", 80),
  oembedConcurrency: positive(env, "KARAOKE_OEMBED_CONCURRENCY", 24),

  // operations
  metricsIntervalMs: positive(env, "KARAOKE_METRICS_INTERVAL_MS", 0) || undefined,
  cspEnforce: env.KARAOKE_CSP_ENFORCE === "1",
  fakeYoutube: env.KARAOKE_FAKE_YOUTUBE === "1",
});

export const config = readConfig();
