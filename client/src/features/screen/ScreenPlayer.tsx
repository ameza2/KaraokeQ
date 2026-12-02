import { useEffect, useRef, useState, type MutableRefObject } from "react";
import type { QueueItem, ReplacedBy, RoomState, ScreenCommand } from "@karaoke/shared";
import { qrSrc, useJoinUrl } from "../../lib/joinUrl.ts";
import { getHostToken, getScreenCode, setScreenCode } from "../../lib/storage.ts";
import { connect, type KSocket } from "../../lib/socket.ts";
import Scrubber from "../../components/Scrubber.tsx";
import { BlockedOverlay, IdleScreen, ReplacedNotice, ScreenCodePrompt, type BlockInfo } from "./ScreenOverlays.tsx";
import { useFullscreen } from "./useFullscreen.ts";

// Minimal typings for the YouTube IFrame Player API.
interface YTPlayer {
  loadVideoById(opts: { videoId: string; startSeconds?: number }): void;
  cueVideoById(opts: { videoId: string; startSeconds?: number }): void;
  getPlayerState(): number; // -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  destroy(): void;
}
declare global {
  interface Window {
    YT?: { Player: new (el: HTMLElement, opts: object) => YTPlayer };
    onYouTubeIframeAPIReady?: () => void;
  }
}

function loadYouTubeApi(): Promise<void> {
  if (window.YT?.Player) return Promise.resolve();
  return new Promise((resolve) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve();
    };
    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      document.head.appendChild(s);
    }
  });
}

/** Playback controls for the fullscreen bar. They go through the room (permission-checked). */
export interface PlayerControls {
  paused: boolean;
  canControl: boolean; // seek + back
  canSkip: boolean;
  canGoBack: boolean; // a previous song exists
  onTogglePause: () => void;
  onSkip: () => void;
  onRewind: () => void;
  onSeek: (seconds: number) => void;
}
export interface PlayerHandle {
  takeBack: () => void;
}
const RESTART_AFTER = 5; // ⏮ restarts the song after this many seconds (matches the server)
const HIDE_AFTER = 3000; // fullscreen controls fade after this long without input
const POLL_MS = 250; // how often the player is read for the seek bar
const REPORT_EVERY = 4; // every 4th read goes to the room: about once a second
const FIRST_NUDGE_MS = 1500; // a song that has not started by now gets a play() ...
const SECOND_CHECK_MS = 2500; // ... and then this long to start, before asking for a tap

/** Browsers only allow sound after the user has interacted with the page. */
const hasUserActivation = () => (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive ?? false;

/**
 * The room's playback output. Joins as the room's (single) screen and plays
 * whatever the server says.
 *  - variant "screen": full-screen display with QR, up-next and a seek bar
 *  - variant "embedded": compact 16:9 player inside the host's room page
 */
export default function ScreenPlayer({
  code,
  variant,
  deviceId,
  autoFull = false,
  controls,
  onReplacedChange,
  handle,
}: {
  code: string;
  variant: "screen" | "embedded";
  deviceId?: string; // the room-page identity of this device (gets host powers while it's the screen)
  autoFull?: boolean; // open straight into full screen (screen mode)
  controls?: PlayerControls;
  /** When given, the parent shows its own "has taken over" message. */
  onReplacedChange?: (replaced: boolean, by: ReplacedBy) => void;
  handle?: MutableRefObject<PlayerHandle | null>;
}) {
  const isScreen = variant === "screen";
  const joinUrl = useJoinUrl(code);
  const [started, setStarted] = useState(hasUserActivation);
  const startedRef = useRef(started); // sound allowed (the user has clicked)
  const [state, setState] = useState<RoomState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsCode, setNeedsCode] = useState<string | null>(null); // the server wants the screen code (why, in words)
  const typedCode = useRef<string | undefined>(undefined); // what was just typed; kept only once the server accepts it
  const [current, setCurrent] = useState<QueueItem | null>(null);
  const [showIntro, setShowIntro] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [replacedBy, setReplacedBy] = useState<ReplacedBy>("screen");
  const [session, setSession] = useState(0); // bump to (re)join as the screen
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [blocked, setBlocked] = useState(false); // browser refused to autoplay
  // YouTube blocks the current video at this page's raw-IP address (it plays fine by hostname)
  const [ipBlocked, setIpBlocked] = useState<BlockInfo | null>(null);
  const playedRef = useRef<string | null>(null); // the item that reached the playing state (an error after that isn't an embed block)
  const rootEl = useRef<HTMLDivElement>(null);
  const { full, setFull, enterNative: enterNativeFull, toggle: toggleFull, exit: exitFullscreen } = useFullscreen(rootEl, autoFull);
  const target = useRef<{ itemId: string; startAt: number } | null>(null); // where playback should begin
  const shouldPlay = useRef(false);

  const playerEl = useRef<HTMLDivElement>(null);
  const player = useRef<YTPlayer | null>(null);
  const ready = useRef(false);
  const currentRef = useRef<QueueItem | null>(null);
  const pending = useRef<ScreenCommand | null>(null);
  const socket = useRef<KSocket | null>(null);

  function apply(cmd: ScreenCommand) {
    if (!ready.current || !player.current) {
      // remember the latest play/stop; pause/resume only matter after a play
      if (cmd.action === "play" || cmd.action === "stop") pending.current = cmd;
      return;
    }
    const p = player.current;
    switch (cmd.action) {
      case "play": {
        if (currentRef.current?.id === cmd.item.id) return;
        setIpBlocked(null);
        currentRef.current = cmd.item;
        playedRef.current = null;
        setCurrent(cmd.item);
        const startSeconds = Math.max(0, Math.floor(cmd.startAt ?? 0));
        // Only announce the singer at the start of a song, not when resuming mid-song.
        setShowIntro(startSeconds < 3);
        const opts = { videoId: cmd.item.videoId, startSeconds };
        target.current = { itemId: cmd.item.id, startAt: cmd.startAt ?? 0 };
        shouldPlay.current = !cmd.paused;
        setBlocked(false);
        // Before the first click, only cue it: the click then presses play while it
        // still counts as a user gesture (a load started later may be refused).
        if (cmd.paused || !startedRef.current) p.cueVideoById(opts);
        else p.loadVideoById(opts);
        if (!cmd.paused && startedRef.current) verifyStarted(cmd.item.id);
        break;
      }
      case "pause":
        shouldPlay.current = false;
        setBlocked(false);
        p.pauseVideo();
        break;
      case "resume":
        shouldPlay.current = true;
        p.playVideo();
        if (currentRef.current) verifyStarted(currentRef.current.id);
        break;
      case "seek":
        if (target.current) target.current = null; // an explicit seek wins over the resume point
        p.seekTo(cmd.seconds, true);
        break;
      case "stop":
        setIpBlocked(null);
        currentRef.current = null;
        target.current = null;
        shouldPlay.current = false;
        setBlocked(false);
        setCurrent(null);
        p.stopVideo();
        break;
    }
  }

  /**
   * Make sure a song that should play actually starts: nudge it once, and if the
   * browser still refuses (phones especially want a fresh tap), ask for a tap.
   */
  function verifyStarted(itemId: string, attempt = 0) {
    setTimeout(
      () => {
        const p = player.current;
        if (!p || currentRef.current?.id !== itemId || !shouldPlay.current) return;
        const st = p.getPlayerState?.();
        if (st !== -1 && st !== 5 && st !== 2) return; // playing or buffering: fine
        if (attempt === 0) {
          // A video loaded into a player that sat idle sometimes stays "unstarted"
          // even though autoplay is allowed; a plain play() starts it.
          p.playVideo();
          verifyStarted(itemId, 1);
        } else setBlocked(true); // the browser really wants a tap
      },
      attempt === 0 ? FIRST_NUDGE_MS : SECOND_CHECK_MS,
    );
  }

  /** The user's tap: start playback from where the room is, inside the gesture. */
  function tapToPlay() {
    const p = player.current;
    setBlocked(false);
    setStarted(true);
    startedRef.current = true;
    if (!p || !ready.current || !currentRef.current || !shouldPlay.current) return;
    const t = target.current;
    if (t && currentRef.current?.id === t.itemId && t.startAt > 1) p.seekTo(t.startAt, true);
    p.playVideo();
    if (currentRef.current) verifyStarted(currentRef.current.id);
  }

  /** Stop the video; there is nothing to stop when the player has not been created yet. */
  function stopPlayerQuietly() {
    try {
      player.current?.stopVideo();
    } catch {
      /* player not created yet */
    }
  }

  // The socket and player callbacks below are set up once; this keeps them calling the latest `apply`.
  const applyRef = useRef(apply);
  applyRef.current = apply;

  // Socket: join as the room's screen. A newer screen elsewhere replaces us.
  useEffect(() => {
    const s = connect();
    socket.current = s;
    let replacedHere = false;
    // (re)joins on every connect — but never after being replaced: a reconnect
    // would silently steal playback back from the screen that took over.
    s.on("connect", () => {
      if (replacedHere) return;
      const screenCode = typedCode.current ?? getScreenCode(code);
      s.emit("screen:join", { code, deviceId, host: window.location.hostname, screenCode, hostToken: getHostToken(code) }, (r) => {
        if (!r.ok) return r.needsScreenCode ? setNeedsCode(r.error) : setError(r.error);
        setNeedsCode(null);
        setScreenCode(code, r.screenCode); // reconnects and reloads then need no typing
        typedCode.current = undefined;
        setState(r.state);
      });
    });
    s.on("room:state", setState);
    s.on("screen:command", (cmd) => applyRef.current(cmd));
    s.on("screen:blocked", (b) => {
      shouldPlay.current = false; // don't also ask for a "tap to play"
      setBlocked(false);
      setIpBlocked(b);
    });
    s.on("screen:replaced", (by) => {
      replacedHere = true;
      setReplacedBy(by);
      s.disconnect(); // our side closes it, so socket.io won't auto-reconnect
      setReplaced(true);
      currentRef.current = null;
      setCurrent(null);
      stopPlayerQuietly();
    });
    // this device joined another room (or the admin closed this one): stay disconnected
    s.on("room:closed", ({ message }) => {
      replacedHere = true;
      setError(message);
      stopPlayerQuietly();
    });
    return () => {
      s.disconnect();
    };
  }, [code, session]);

  // Create the player (hidden behind the start overlay until the first click).
  useEffect(() => {
    let cancelled = false;
    loadYouTubeApi().then(() => {
      if (cancelled || !playerEl.current) return;
      player.current = new window.YT!.Player(playerEl.current, {
        width: "100%",
        height: "100%",
        playerVars: { autoplay: 1, controls: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, origin: window.location.origin },
        events: {
          onReady: () => {
            if (import.meta.env.DEV) (window as unknown as { __kplayer: unknown }).__kplayer = player.current; // test hook
            ready.current = true;
            const cmd = pending.current;
            pending.current = null;
            if (cmd) applyRef.current(cmd);
          },
          onStateChange: (e: { data: number }) => {
            const item = currentRef.current;
            if (e.data === 1) {
              if (item) playedRef.current = item.id;
              setBlocked(false);
              // Some players ignore startSeconds: jump to where the room actually is.
              const t = target.current;
              if (t && item?.id === t.itemId) {
                target.current = null;
                const now = player.current?.getCurrentTime() ?? 0;
                if (Math.abs(now - t.startAt) > 2) player.current?.seekTo(t.startAt, true);
              }
            }
            if (item && e.data === 0) socket.current?.emit("screen:event", { type: "ended", itemId: item.id });
          },
          onError: (e: { data: number }) => {
            const item = currentRef.current;
            if (item) socket.current?.emit("screen:event", { type: "error", itemId: item.id, errorCode: e.data, played: playedRef.current === item.id });
          },
        },
      });
    });
    return () => {
      cancelled = true;
      ready.current = false;
      try {
        player.current?.destroy(); // removes the iframe and the API's listeners
      } catch {
        /* already gone */
      }
      player.current = null;
    };
  }, []); // created right away (hidden) so the first click can start playback itself

  // Poll the player; report position ~1/s so phones can show and control it.
  useEffect(() => {
    if (!current) return;
    setTime(0);
    setDuration(0);
    let tick = 0;
    const id = setInterval(() => {
      const p = player.current;
      if (!p?.getCurrentTime) return;
      const t = p.getCurrentTime() || 0;
      const d = p.getDuration() || 0;
      setTime(t);
      setDuration(d);
      // Only real playback (1 playing, 2 paused): a cued/loading video would report 0:00.
      const st = p.getPlayerState?.();
      if (++tick % REPORT_EVERY === 0 && (st === 1 || st === 2)) socket.current?.emit("screen:progress", { itemId: current.id, time: t, duration: d });
    }, POLL_MS);
    return () => clearInterval(id);
  }, [current?.id]);

  const seek = (to: number) => {
    if (!current) return;
    player.current?.seekTo(to, true);
    setTime(to);
    socket.current?.emit("screen:progress", { itemId: current.id, time: to, duration });
  };

  useEffect(() => {
    if (!showIntro) return;
    const t = setTimeout(() => setShowIntro(false), 7000);
    return () => clearTimeout(t);
  }, [showIntro, current?.id]);

  const fullTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(fullTimer.current), []);
  const takeBack = () => {
    setReplaced(false);
    setSession((n) => n + 1);
    if (autoFull) {
      // screen mode: back to full screen (still inside the click, so the browser allows it)
      setFull(true);
      fullTimer.current = setTimeout(() => void enterNativeFull(), 50);
    }
  };
  if (handle) handle.current = { takeBack };
  useEffect(() => {
    onReplacedChange?.(replaced, replacedBy);
    if (!replaced) return;
    exitFullscreen(); // the player is hidden now, and a fullscreen hidden element would cover the page
  }, [replaced, replacedBy]);

  // ----- fullscreen control bar: shows on any input, fades after HIDE_AFTER -----
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const timeRef = useRef(0);
  timeRef.current = time;
  const [active, setActive] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const poke = () => {
    setActive(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setActive(false), HIDE_AFTER);
  };
  const fsBar = full && !!controls && !!current; // YouTube-style bar while a song plays full screen
  const uiVisible = active || !!controls?.paused;

  const seekVia = (to: number) => {
    const c = controlsRef.current;
    if (!c?.canControl) return;
    player.current?.seekTo(to, true); // feels instant; the room confirms it
    setTime(to);
    c.onSeek(to);
  };

  useEffect(() => {
    if (!fsBar) return;
    poke();
    const onKey = (e: KeyboardEvent) => {
      const c = controlsRef.current;
      if (!c) return;
      poke();
      const d = duration;
      const k = e.key.toLowerCase();
      if (k === " " || k === "k") c.onTogglePause();
      else if ((k === "arrowright" || k === "l") && d) seekVia(Math.min(d - 0.5, timeRef.current + 10));
      else if ((k === "arrowleft" || k === "j") && d) seekVia(Math.max(0, timeRef.current - 10));
      else if (k === "n" && e.shiftKey && c.canSkip) c.onSkip();
      else if (k === "p" && e.shiftKey && c.canControl) c.onRewind();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointermove", poke);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointermove", poke);
      clearTimeout(hideTimer.current);
    };
  }, [fsBar, duration]);

  /**
   * Tap/click on the video toggles pause (like YouTube). In full screen, touch shows the
   * controls first. In the small window only people who can control playback may do it.
   */
  const onVideoPointer = (e: React.PointerEvent) => {
    const c = controlsRef.current;
    if (!c || !startedRef.current) return;
    if (!fsBar) {
      if (c.canControl) c.onTogglePause();
      return;
    }
    const wasVisible = uiVisible;
    poke();
    if (e.pointerType === "touch" && !wasVisible) return;
    controlsRef.current?.onTogglePause();
  };

  if (needsCode !== null)
    return (
      <ScreenCodePrompt
        isScreen={isScreen}
        message={needsCode}
        onSubmit={(c) => {
          typedCode.current = c;
          setSession((n) => n + 1); // join again with it
        }}
      />
    );
  if (error) return isScreen ? <main className="screen-msg">{error}</main> : <div className="embed-note error">{error}</div>;

  // Note: the player stays mounted while replaced; unmounting it would kill the
  // YouTube iframe and "take it back" would then have nothing to play on.
  const replacedNote = replaced && <ReplacedNotice isScreen={isScreen} by={replacedBy} code={code} onTakeBack={takeBack} />;

  const big = isScreen || full; // screen-style overlays

  const upNext = state?.queue.slice(0, 5) ?? [];
  const playing = !!current;

  return (
    <>
    {!isScreen && !onReplacedChange && replacedNote}
    <div ref={rootEl} className={isScreen ? "screen" : `embed${full ? " full" : ""}${fsBar && !uiVisible ? " ui-hidden" : ""}`} hidden={!isScreen && replaced}>
      {isScreen && replacedNote}
      <div className={`player ${playing ? "" : "hidden"}`}>
        <div ref={playerEl} />
      </div>

      {!started && (
        <button
          className="start-overlay"
          onClick={() => {
            tapToPlay(); // marks sound as allowed and, if a song is waiting, plays it inside this click
            if (full) void enterNativeFull();
          }}
        >
          <div className="orb" aria-hidden="true" />
          <div className="start-title">{big ? "Click to start the karaoke screen" : "Tap to play here"}</div>
          <div className="muted">Browsers need one click before they'll play sound.</div>
        </button>
      )}

      {started && !playing && <IdleScreen big={big} joinUrl={joinUrl} code={code} upNext={upNext} />}

      {playing && (
        <>
          {big && (
            <div className={`corner-join${fsBar ? " with-bar" : ""}${fsBar && !uiVisible ? " faded" : ""}`}>
              <img className="qr" src={qrSrc(joinUrl)} alt="" />
              <div className="small">
                Join: <b>{code}</b>
              </div>
            </div>
          )}
          {showIntro && current && (
            <div className="intro">
              <div className="eyebrow">Now singing</div>
              <div className="intro-singer">{current.singerName}</div>
              <div className="intro-title">{current.title}</div>
            </div>
          )}
          {big && upNext[0] && !fsBar && (
            <div className="next-ticker">
              Up next: <b>{upNext[0].singerName}</b> · {upNext[0].title}
            </div>
          )}
          {state?.paused && <div className="paused-badge">Paused</div>}
          {big && !fsBar && <ScreenSeekBar time={time} duration={duration} paused={!!state?.paused} onSeek={seek} />}
          {/* catches pointer input over the iframe (which would otherwise swallow it) */}
          <div className={`seek-catcher${controls?.canControl ? " clickable" : ""}`} onPointerUp={onVideoPointer} />
          {fsBar && controls && (
            <FullControls
              c={controls}
              next={upNext[0]}
              time={time}
              duration={duration}
              visible={uiVisible}
              onSeek={seekVia}
              onActivity={poke}
              onExit={toggleFull}
            />
          )}
        </>
      )}

      {ipBlocked && (
        <BlockedOverlay
          key={ipBlocked.itemId}
          block={ipBlocked}
          onSkip={() => {
            socket.current?.emit("screen:event", { type: "skip-blocked", itemId: ipBlocked.itemId });
            setIpBlocked(null);
          }}
        />
      )}

      {blocked && started && (
        <button className="start-overlay tap-play" onClick={tapToPlay}>
          <span className="tap-icon" aria-hidden="true">▶</span>
          <span className="start-title">Tap to play</span>
          <span className="muted">This browser needs a tap before it plays sound.</span>
        </button>
      )}

      {!isScreen && started && !fsBar && (
        <button className="full-btn" onClick={toggleFull} aria-label={full ? "Exit full screen" : "Full screen"}>
          {full ? "✕" : "⛶"}
        </button>
      )}
    </div>
    </>
  );
}

/** Fullscreen toolbar: seek bar on top, transport buttons below (YouTube-style). */
function FullControls({
  c,
  next,
  time,
  duration,
  visible,
  onSeek,
  onActivity,
  onExit,
}: {
  c: PlayerControls;
  next?: QueueItem; // the song after this one
  time: number;
  duration: number;
  visible: boolean;
  onSeek: (t: number) => void;
  onActivity: () => void;
  onExit: () => void;
}) {
  const backEnabled = c.canControl && (c.canGoBack || time >= RESTART_AFTER);
  return (
    <div className={`fs-controls ${visible ? "" : "faded"}`} onPointerDown={onActivity} onPointerMove={onActivity}>
      {next && (
        <div className="fs-next">
          Up next: <b>{next.singerName}</b> · {next.title}
        </div>
      )}
      <Scrubber className="fs-scrub" time={time} duration={duration} onSeek={onSeek} onActivity={onActivity} readOnly={!c.canControl} />
      <div className="fs-row">
        <button
          className="fs-btn"
          disabled={!backEnabled}
          onClick={c.onRewind}
          aria-label={time >= RESTART_AFTER ? "Restart song" : "Previous song"}
          title={time >= RESTART_AFTER ? "Restart (Shift+P)" : "Previous song (Shift+P)"}
        >
          ⏮
        </button>
        <button className="fs-btn play" onClick={c.onTogglePause} aria-label={c.paused ? "Play" : "Pause"} title={`${c.paused ? "Play" : "Pause"} (Space)`}>
          {c.paused ? "▶" : "❚❚"}
        </button>
        <button className="fs-btn" disabled={!c.canSkip} onClick={c.onSkip} aria-label="Skip" title="Skip (Shift+N)">
          ⏭
        </button>
        <span className="fs-spacer" />
        <button className="fs-btn" onClick={onExit} aria-label="Exit full screen" title="Exit full screen (Esc)">
          ✕
        </button>
      </div>
    </div>
  );
}

/** Screen seek bar: auto-hides while playing; ←/→ (remotes) jump 10 seconds. */
function ScreenSeekBar({ time, duration, paused, onSeek }: { time: number; duration: number; paused: boolean; onSeek: (t: number) => void }) {
  const [visible, setVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const poke = () => {
    setVisible(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setVisible(false), 3000);
  };

  useEffect(() => {
    poke();
    return () => clearTimeout(hideTimer.current);
  }, []);

  // the listeners are added once; they read the latest position through a ref, so the 250ms clock
  // does not re-subscribe them on every render
  const latest = useRef({ time, duration, onSeek, poke });
  latest.current = { time, duration, onSeek, poke };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { time, duration, onSeek, poke } = latest.current;
      poke();
      if (!duration) return;
      if (e.key === "ArrowRight") onSeek(Math.min(duration - 0.5, time + 10));
      else if (e.key === "ArrowLeft") onSeek(Math.max(0, time - 10));
      else return;
      e.preventDefault();
    };
    const onMouse = () => latest.current.poke();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousemove", onMouse);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousemove", onMouse);
    };
  }, []);

  return (
    <Scrubber
      className={`seekbar ${visible || paused ? "" : "faded"}`}
      time={time}
      duration={duration}
      onSeek={(t) => {
        onSeek(t);
        poke();
      }}
      onActivity={poke}
    />
  );
}
