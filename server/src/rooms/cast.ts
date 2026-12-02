import { randomUUID } from "node:crypto";
import { Progress, QueueItem } from "@karaoke/shared";
import { LoungeOutput, PairCodeRejected, pairCast } from "../playback/lounge.ts";
import { isEmbeddable, videoInfo } from "../search.ts";
import type { Room } from "./room.ts";

/** Which room is casting to which TV (by the TV's screen id): the newest pairing wins. */
const castOwners = new Map<string, Room>();

/**
 * A room's YouTube cast (Lounge protocol): pairing, the TV's events, takeovers by the
 * TV remote, and the hand-back to the browser screen. The room keeps the state
 * (`mode`, `lounge`, `pausePending`); this drives it.
 */
export class RoomCast {
  constructor(private room: Room) {}

  private pairing = false;
  /** Set when the room is gone: a pairing still in flight must not attach to it. */
  private disposed = false;
  /** Songs may have been queued that only play on YouTube: check them when a screen takes over. */
  private needsEmbedCheck = false;

  /**
   * Pair the YouTube cast and move playback there, from the current position.
   * Returns the TV's name, or an error message. `rejected` is set when YouTube said the code is
   * wrong, which is the only kind of failure that counts as a wrong guess against the caller.
   */
  async pairCast(rawCode: string): Promise<{ error: string; rejected?: true } | { name: string }> {
    if (this.room.lounge) return { error: "Stop casting first, then pair the new code." };
    if (this.pairing) return { error: "Already pairing, one moment." };
    this.pairing = true;
    let claimed: string | null = null; // the TV's screen id, once this room is its owner
    let lounge: LoungeOutput | null = null;
    try {
      const session = await this.openSession(rawCode);
      lounge = session.lounge;
      claimed = session.screenId;
      await this.claimTv(session.screenId);
      if (this.disposed) throw new Error("This room was closed.");
      this.startCast(lounge);
      return { name: lounge.name };
    } catch (err) {
      if (lounge && this.room.lounge !== lounge) await lounge.dispose();
      if (claimed && castOwners.get(claimed) === this.room && this.room.lounge !== lounge) castOwners.delete(claimed);
      this.room.say(`YouTube cast pairing failed: ${(err as Error).message}`);
      return { error: (err as Error).message, ...(err instanceof PairCodeRejected ? { rejected: true as const } : {}) };
    } finally {
      this.pairing = false;
    }
  }

  /** Look the TV up by its link code and open a session with it. */
  private async openSession(rawCode: string): Promise<{ lounge: LoungeOutput; screenId: string }> {
    const target = await pairCast(rawCode);
    const lounge = new LoungeOutput(target);
    try {
      await lounge.connect();
    } catch (err) {
      await lounge.dispose();
      throw err;
    }
    if (this.disposed) {
      await lounge.dispose();
      throw new Error("This room was closed.");
    }
    return { lounge, screenId: target.screenId };
  }

  /**
   * The newest connection wins: this room becomes the TV's owner right away (so a second room
   * pairing the same TV while we wait sees us, not nobody), and the previous owner loses it
   * without stopping the video this room is about to start.
   */
  private async claimTv(screenId: string) {
    const rival = castOwners.get(screenId);
    castOwners.set(screenId, this.room);
    if (rival && rival !== this.room) await rival.useScreen("The YouTube cast moved to another room. Pair again or open a screen.", { leaveTv: true });
  }

  /** Make the TV the room's output and move the current song to it, from where it is. */
  private startCast(lounge: LoungeOutput) {
    this.needsEmbedCheck = true;
    this.room.replaceScreens(null, "cast"); // any joined screen is replaced
    this.room.freezeProgress();
    const startAt = this.room.currentTime();
    this.room.lounge = lounge;
    this.wireLounge(lounge);
    this.room.mode = "lounge";
    this.room.resumeIfHeld(); // a song held when the last output stopped starts on the TV
    if (this.room.nowPlaying) void lounge.play(this.room.nowPlaying, { startAt, paused: this.room.paused });
    void lounge.syncNow(); // picks up a video the TV was already playing
    this.room.say(`YouTube cast paired: "${lounge.name}"`);
    this.room.broadcast();
  }

  private wireLounge(lounge: LoungeOutput) {
    lounge.on("ended", (itemId: string) => {
      if (this.room.nowPlaying?.id === itemId) this.room.advance();
    });
    lounge.on("start-failed", (itemId: string) => {
      const item = this.room.nowPlaying;
      if (!item || item.id !== itemId) return;
      this.room.say(`YouTube cast didn't start "${item.title}" (${item.videoId}), skipping`);
      this.room.notify(item.singerId, { level: "error", message: `"${item.title}" didn't start on YouTube and was skipped.` });
      this.room.advance();
    });
    // the TV reports an external video's position as "external": map it to the room's item
    lounge.on("progress", (p: Progress) => this.room.reportProgress(p.itemId === "external" && this.room.nowPlaying?.external ? { ...p, itemId: this.room.nowPlaying.id } : p));
    // someone used the TV remote: follow it instead of fighting it
    lounge.on("remote-state", (s: "playing" | "paused") => this.syncPaused(s === "paused"));
    lounge.on("settled", () => {
      if (!this.room.pausePending) return;
      this.room.pausePending = false;
      this.room.broadcast();
    });
    // The TV started another video by itself: show it as the current video. Someone chose
    // that on purpose, so the song it replaced is dropped; the queue carries on after it.
    lounge.on("external", (videoId: string) => this.takeOver(videoId));
    lounge.on("external-ended", () => {
      if (this.room.nowPlaying?.external) this.room.advance();
    });
    lounge.on("external-idle", () => {
      // back on the TV's home screen: nothing plays, the queue waits
      if (!this.room.nowPlaying?.external) return;
      this.room.say("Cast left its own video; queue on hold");
      this.room.clearStage();
    });
    // The TV left one of our songs. At the end that's just the end; earlier it was a
    // deliberate change, so the song is dropped and the queue waits.
    lounge.on("idle", (itemId: string) => {
      const item = this.room.nowPlaying;
      if (!item || item.id !== itemId) return;
      const d = this.room.progress?.itemId === item.id ? this.room.progress.duration : 0;
      if (d && this.room.currentTime() >= d - 8) return this.room.advance();
      this.room.say(`Cast left "${item.title}" before the end, dropped; queue on hold`);
      this.room.clearStage();
      this.room.notify(item.singerId, { level: "info", message: `"${item.title}" was stopped on YouTube.` });
      if (this.room.hostId && this.room.hostId !== item.singerId) this.room.notify(this.room.hostId, { level: "info", message: `"${item.title}" was stopped on YouTube. The queue is on hold; press play to carry on.` });
    });
    lounge.on("link", (up: boolean) => {
      // The TV keeps playing when our link drops, so the song and its clock carry on as they were.
      this.room.say(`YouTube cast ${up ? "connected" : "disconnected"}`);
      if (up) void lounge.syncNow();
      this.room.broadcast();
    });
    // A short drop is retried by the lounge itself. After LOST_AFTER_MS the TV has most likely started a
    // new session this pairing cannot rejoin, so the cast is ended: the host pairs again or opens a screen.
    // The TV is left alone (we cannot reach it), and the song stays on stage for whichever output comes next.
    lounge.on("lost", () => {
      if (this.room.lounge !== lounge) return;
      this.stopCast("Lost contact with the YouTube cast. Pair it again, or open a screen to keep playing.", { leaveTv: true }).catch((e) => console.warn("ending the lost cast failed:", e));
    });
  }

  /** Nothing on stage (the queue is untouched). */

  private takeOver(videoId: string) {
    if (this.room.nowPlaying?.videoId === videoId && this.room.nowPlaying.external) return;
    const replaced = this.room.nowPlaying && !this.room.nowPlaying.external ? this.room.nowPlaying : null; // dropped: the change was deliberate
    if (replaced) this.room.notify(replaced.singerId, { level: "info", message: `"${replaced.title}" was replaced by another video from the TV remote.` });
    const item: QueueItem = {
      id: randomUUID(),
      videoId,
      title: "Playing on YouTube from TV remote",
      channel: "",
      duration: "",
      singerId: "",
      singerName: "TV remote",
      addedAt: Date.now(),
      external: true,
    };
    this.room.nowPlaying = item;
    this.room.paused = false;
    this.room.progress = null;
    this.room.progressAt = null;
    this.room.say(`Cast started its own video (${videoId})${replaced ? `, replacing "${replaced.title}" (dropped)` : ""}`);
    this.room.broadcast();
    void videoInfo(videoId).then((info) => {
      if (!info || this.room.nowPlaying?.id !== item.id) return;
      item.title = info.title || item.title;
      item.channel = info.channel;
      this.room.broadcast();
    });
  }

  /** The TV's own remote paused/resumed: mirror it without sending a command back. */
  private syncPaused(paused: boolean) {
    if (!this.room.nowPlaying || this.room.paused === paused) return;
    if (paused) this.room.freezeProgress();
    this.room.paused = paused;
    if (!paused && this.room.progress && this.room.playbackLive()) this.room.progressAt = Date.now();
    this.room.broadcast();
  }

  private async dropLounge() {
    const old = this.room.lounge;
    this.room.lounge = null;
    this.room.pausePending = false;
    if (old && castOwners.get(old.screen.screenId) === this.room) castOwners.delete(old.screen.screenId);
    await old?.dispose();
  }

  /**
   * The web player can only play videos the uploader allows to be embedded, but the
   * YouTube cast plays anything. When a screen takes over after casting, take the songs
   * it can't play out of the queue (and off the stage), and tell their singers.
   * Does nothing unless the room has cast since the last check.
   */
  async dropUnembeddable() {
    if (!this.needsEmbedCheck || this.room.mode !== "screen") return;
    this.needsEmbedCheck = false;
    const items = [this.room.nowPlaying, ...this.room.queue].filter((x): x is QueueItem => !!x && !x.external);
    const flags = await Promise.all(items.map((x) => isEmbeddable(x.videoId)));
    const blocked = new Set(items.filter((_, i) => !flags[i]).map((x) => x.id));
    if (blocked.size === 0) return;
    // dropped, not played: nothing is logged or added to the history
    this.room.dropWhere((x) => blocked.has(x.id), (dropped) => {
      for (const x of dropped) this.room.say(`dropped "${x.title}" (${x.videoId}): only plays on YouTube`);
      const bySinger = new Map<string, QueueItem[]>();
      for (const x of dropped) bySinger.set(x.singerId, [...(bySinger.get(x.singerId) ?? []), x]);
      for (const [singerId, list] of bySinger)
        this.room.notify(singerId, {
          level: "error",
          message: list.length === 1 ? `"${list[0].title}" only plays on YouTube, so it was removed.` : `${list.length} of your songs only play on YouTube, so they were removed.`,
        });
    });
  }

  /**
   * End the cast: the TV is told to stop (unless `leaveTv`, or it is playing its own video), the link is closed
   * and the room goes back to the screen output. Returns where the song on stage had got to.
   */
  private async endCast(message: string | undefined, opts: { leaveTv?: boolean }): Promise<number | null> {
    const lounge = this.room.lounge;
    if (!lounge) return null;
    this.room.freezeProgress();
    const startAt = this.room.currentTime();
    // a video the TV started itself can't be moved to the browser screen; leave it on the TV
    if (this.room.nowPlaying?.external) {
      this.room.nowPlaying = null;
      this.room.progress = null;
      this.room.progressAt = null;
    } else if (!opts.leaveTv) void lounge.stop();
    await this.dropLounge();
    this.room.mode = "screen";
    this.room.say(message ? `YouTube cast unpaired: ${message}` : "YouTube cast unpaired");
    return startAt;
  }

  /**
   * Stop casting and wait: the song on stage and the queue stay as they are, on hold, until a screen
   * joins (it carries on from this spot) or a new cast is paired. Nothing is moved or removed meanwhile.
   */
  async stopCast(message?: string, opts: { leaveTv?: boolean } = {}) {
    if ((await this.endCast(message, opts)) === null) return;
    this.room.holdForOutput(); // nothing is playing now: show it paused, and start it when an output arrives
    if (message && this.room.hostId) this.room.notify(this.room.hostId, { level: "info", message });
    this.room.broadcast();
  }

  /** A screen is taking over: end the cast and carry on from the same spot on the browser screen. */
  async useScreen(message?: string, opts: { leaveTv?: boolean } = {}) {
    const startAt = await this.endCast(message, opts);
    if (startAt === null) return;
    const onStage = this.room.nowPlaying;
    if (!opts.leaveTv) await this.dropUnembeddable();
    // (if the song on stage was dropped, the next one has already started from the top)
    if (this.room.nowPlaying && this.room.nowPlaying === onStage) void this.room.screenOutput.play(this.room.nowPlaying, { startAt, paused: this.room.paused });
    if (message && this.room.hostId) this.room.notify(this.room.hostId, { level: "error", message });
    this.room.broadcast();
  }

  async dispose() {
    this.disposed = true;
    await this.dropLounge();
  }
}
