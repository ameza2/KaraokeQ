import { randomBytes } from "node:crypto";
import { onSweep } from "../sweeper.ts";

export const SESSION_MS = 12 * 3600e3;
/** Sessions one account may hold at once; a newer sign-in past this ends the oldest. */
const MAX_PER_USER = 20;

export interface Session {
  username: string;
  mustChangePassword: boolean;
  expires: number;
}

/** Admin sign-ins, kept in memory (a restart signs the admin out). */
export class SessionStore {
  private byToken = new Map<string, Session>();

  constructor(private readonly ttlMs = SESSION_MS, private readonly maxPerUser = MAX_PER_USER) {
    onSweep(() => this.sweep(), 10 * 60e3);
  }

  /** Start a session and return its token. */
  issue(who: Pick<Session, "username" | "mustChangePassword">): string {
    const mine = [...this.byToken].filter(([, s]) => s.username === who.username);
    // the map is in sign-in order, so the first of them is the oldest
    for (const [token] of mine.slice(0, Math.max(0, mine.length - this.maxPerUser + 1))) this.byToken.delete(token);
    const token = randomBytes(32).toString("hex");
    this.byToken.set(token, { username: who.username, mustChangePassword: who.mustChangePassword, expires: Date.now() + this.ttlMs });
    return token;
  }

  get(token: string | undefined): Session | undefined {
    const s = token ? this.byToken.get(token) : undefined;
    return s && s.expires > Date.now() ? s : undefined;
  }

  revoke(token: string) {
    this.byToken.delete(token);
  }

  revokeAll() {
    this.byToken.clear();
  }

  get size() {
    return this.byToken.size;
  }

  private sweep() {
    const now = Date.now();
    for (const [token, s] of this.byToken) if (s.expires < now) this.byToken.delete(token);
  }
}
