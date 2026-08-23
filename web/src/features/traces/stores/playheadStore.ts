/**
 * playheadStore - the trace playback engine as a per-mount vanilla Zustand store.
 *
 * One store instance per mounted trace view (created by PlayheadProvider with a
 * lazy useState, per the frontend-large-feature-architecture skill). All
 * playback state lives here; all mutations are named store actions. The RAF
 * loop is owned by the store closure and reads live state via get() each tick,
 * so a trace/data change mid-playback can never leave a stale rate or duration
 * running.
 *
 * Consumption model (re-render discipline):
 * - Discrete flags (isPlaying, showPlayhead) and the active-observation Set are
 *   read via `useStore(store, selector)` — subscribers re-render only when
 *   their slice changes (the active Set changes on boundary crossings, a
 *   handful of times per second, never per frame).
 * - The ~60fps playhead position is consumed imperatively: subscribe to the
 *   store and write the DOM directly (see subscribePosition in
 *   PlayheadContext). playheadSec IS in store state, but nothing subscribes to
 *   it through React.
 */

import { createStore, type StoreApi } from "zustand/vanilla";
import { type TreeNode } from "../types/treeNode";

/** Activation window of one observation, in seconds from the timeline origin. */
export type NodeWindow = { id: string; startSec: number; endSec: number };

/**
 * Playback phase. The sweep is bracketed by two anchor holds that light the
 * graph's synthetic __start__/__end__ nodes — those carry no observation of
 * their own (buildGraphCanvasData fabricates them with render-time
 * timestamps), so they can never glow off the activation windows and are
 * driven from here instead.
 * "end" is only ever entered for a run that actually finished; see
 * traceCompleted.
 */
export type PlaybackPhase = "idle" | "start" | "sweep" | "end";

export const EMPTY_ACTIVE_IDS: ReadonlySet<string> = new Set();

// Playback compresses to at most this many wall-clock seconds: traces shorter
// than this play in real time; anything longer scales so the whole trace plays
// in exactly this window at 1× (the user speed multiplier scales from there).
export const PLAYBACK_MAX_SECONDS = 10;
/** User-selectable speed multipliers applied on top of the compressed base rate. */
export const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];
// RAF suspends in hidden tabs; cap the resumed delta so playback sweeps
// instead of teleporting to the end after a background-tab or GC stall.
const MAX_FRAME_SECONDS = 0.25;
// End-of-trace epsilon: at/after this close to the end, "play" restarts from 0.
const END_EPSILON_SECONDS = 0.05;
// Every observation glows for at least this many WALL-CLOCK seconds during
// playback, however short it is in trace time (windows are padded by this
// span × the playback rate).
const MIN_GLOW_WALL_SECONDS = 0.2;
// The __start__/__end__ anchor nodes hold the graph alone for this many
// WALL-CLOCK seconds, before and after the sweep.
const ANCHOR_HOLD_WALL_SECONDS = 1;

/**
 * Anchor hold in milliseconds. Divided by the speed multiplier so 2× playback
 * is brisk end to end rather than sweeping fast between two full-length
 * holds — the same "wall-clock, scaled by speed" contract as the minimum glow.
 */
export function anchorHoldMs(speed: PlaybackSpeed): number {
  return (ANCHOR_HOLD_WALL_SECONDS / speed) * 1000;
}

/**
 * Did this run actually finish? Only a trace whose top-level spans all carry
 * an end time did — a killed, crashed or still-streaming run leaves endTime
 * null, and gets no __end__ anchor. Deliberately NOT a check on level/status:
 * a run that ended in an error still ended, and on agent traces ERROR is
 * dominated by LangGraph handoffs that are not failures at all.
 * The v3 TRACE wrapper is not an observation and carries no reliable end time,
 * so completion is decided by the real spans underneath it. Pure.
 */
export function isTraceCompleted(roots: TreeNode[]): boolean {
  const spans = roots.flatMap((root) =>
    root.type === "TRACE" ? root.children : [root],
  );
  if (spans.length === 0) return false;
  return spans.every((span) => span.endTime != null);
}

export interface PlayheadState {
  /** Total trace span in seconds (0 = no timeline to play). */
  traceDuration: number;
  /** Padded activation windows for every node in the tree. */
  nodeWindows: NodeWindow[];
  /** Unpadded windows — padding re-derives from these when the speed changes. */
  rawNodeWindows: NodeWindow[];
  /** User speed multiplier on top of the compressed base rate. */
  speed: PlaybackSpeed;
  /** Playhead time in seconds from the timeline origin. Updated ~60fps during
   * playback — consume imperatively (store.subscribe), not via useStore. */
  playheadSec: number;
  isPlaying: boolean;
  showPlayhead: boolean;
  /** Which beat of playback is running — drives the graph's anchor nodes. */
  phase: PlaybackPhase;
  /** Whether the run finished, i.e. whether an __end__ anchor is warranted. */
  traceCompleted: boolean;
  /** Observations "playing" at the playhead — drives the timeline/graph glow. */
  activeIds: ReadonlySet<string>;
  actions: {
    play: () => void;
    pause: () => void;
    /** Clear the playhead entirely (position, glow, visibility). */
    stop: () => void;
    /** Move the playhead to an absolute time (seconds from origin) and pause. */
    seekToSec: (sec: number) => void;
    /**
     * Change the speed multiplier. Takes effect immediately (the RAF loop
     * reads it live) and re-pads the glow windows so the minimum wall-clock
     * glow holds at the new rate. Kept across trace loads — it's a user
     * preference, not trace state.
     */
    setSpeed: (speed: PlaybackSpeed) => void;
    /**
     * Integration seam: sync trace-derived inputs into the store.
     * `hard` (a different trace loaded) also resets playback; a soft sync
     * (same trace, roots churn — level filter, refetch) re-clamps the playhead
     * against the new geometry and keeps playback running.
     */
    syncTrace: (input: {
      traceDuration: number;
      nodeWindows: NodeWindow[];
      traceCompleted: boolean;
      hard: boolean;
    }) => void;
  };
}

export type PlayheadStore = StoreApi<PlayheadState>;

/** Playback rate in trace-seconds per wall-clock second. */
export function playbackRate(traceDuration: number): number {
  return traceDuration > PLAYBACK_MAX_SECONDS
    ? traceDuration / PLAYBACK_MAX_SECONDS
    : 1;
}

/**
 * Flatten the trace tree into activation windows (seconds from origin).
 * The synthetic TRACE wrapper (v3 traces) gets no window: it isn't an
 * observation, and its zero-width window (endTime null) would otherwise be
 * padded into a brief bogus glow of the trace-name row at playback start.
 * Iterative to avoid stack overflow on deep trees. Pure — unit-testable.
 */
export function buildNodeWindows(
  roots: TreeNode[],
  traceStartTime: Date,
): NodeWindow[] {
  const originMs = traceStartTime.getTime();
  const out: NodeWindow[] = [];
  const stack: TreeNode[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    for (const child of node.children) stack.push(child);
    if (node.type === "TRACE") continue;
    const startSec = (node.startTime.getTime() - originMs) / 1000;
    const endSec =
      ((node.endTime ?? node.startTime).getTime() - originMs) / 1000;
    out.push({ id: node.id, startSec, endSec });
  }
  return out;
}

/**
 * Pad windows so every observation stays active for at least
 * MIN_GLOW_WALL_SECONDS of wall-clock playback — otherwise zero/short-duration
 * observations (events, fast tool calls) would never light up: the playhead
 * samples at frame granularity and playback compresses long traces, so a 5ms
 * span inside a compressed 10s sweep is far narrower than one frame.
 * The pad scales with the user speed multiplier: at 2× the playhead covers
 * twice the trace-time per frame, so the window needs twice the span to glow
 * for the same wall-clock time.
 * Activation-only: rendered bar geometry does NOT use these windows. Pure.
 */
export function padActivationWindows(
  windows: NodeWindow[],
  traceDuration: number,
  speed: PlaybackSpeed = 1,
): NodeWindow[] {
  const minSpanSec =
    MIN_GLOW_WALL_SECONDS * playbackRate(traceDuration) * speed;
  return windows.map((w) =>
    w.endSec - w.startSec >= minSpanSec
      ? w
      : { ...w, endSec: w.startSec + minSpanSec },
  );
}

/**
 * The ids active anywhere in the swept interval [lo, hi]. Sweep semantics (not
 * point sampling) so a dropped/throttled frame cannot skip over a short
 * observation without it ever glowing. Pure.
 */
export function computeActiveIds(
  windows: NodeWindow[],
  lo: number,
  hi: number,
): Set<string> {
  const next = new Set<string>();
  for (const w of windows) {
    if (w.startSec <= hi && w.endSec >= lo) next.add(w.id);
  }
  return next;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function createPlayheadStore(): PlayheadStore {
  // RAF handle + frame clock are per-instance (a trace peek and the full trace
  // page can mount two providers) — they live in this closure, not module scope.
  let raf: number | null = null;
  let lastTs = 0;
  // Anchor-hold timer. Same per-instance ownership as the RAF handle.
  let holdTimer: ReturnType<typeof setTimeout> | null = null;

  return createStore<PlayheadState>()((set, get) => {
    const cancelRaf = () => {
      if (raf != null) cancelAnimationFrame(raf);
      raf = null;
    };

    const cancelHold = () => {
      if (holdTimer != null) clearTimeout(holdTimer);
      holdTimer = null;
    };

    // Every interruption (pause, stop, seek, trace swap) must stop BOTH clocks
    // — a surviving hold timer would fire a phase change into a playback that
    // is no longer running.
    const haltClocks = () => {
      cancelRaf();
      cancelHold();
    };

    // Move the playhead across [prevSec, sec]: clamp, recompute the active set
    // over the swept interval, and commit the Set only when it changed (a
    // boundary crossing) so React subscribers don't wake every frame.
    const positionPlayhead = (sec: number, prevSec = sec) => {
      const { traceDuration, nodeWindows, activeIds } = get();
      const clamped = clamp(sec, 0, traceDuration);
      const lo = Math.min(clamped, clamp(prevSec, 0, traceDuration));
      const next = computeActiveIds(nodeWindows, lo, clamped);
      if (setsEqual(activeIds, next)) {
        set({ playheadSec: clamped });
      } else {
        set({ playheadSec: clamped, activeIds: next });
      }
    };

    const pause = () => {
      haltClocks();
      set({ isPlaying: false, phase: "idle" });
    };

    // Close the sweep. A finished run gets the __end__ anchor: the glow is
    // cleared so the anchor holds the graph alone, mirroring the start beat.
    // A run that never ended stops here with __end__ left dark — that absence
    // is the signal.
    const finishSweep = () => {
      cancelRaf();
      if (!get().traceCompleted) {
        set({ isPlaying: false, phase: "idle" });
        return;
      }
      set({ phase: "end", activeIds: EMPTY_ACTIVE_IDS });
      holdTimer = setTimeout(() => {
        holdTimer = null;
        set({ isPlaying: false, phase: "idle" });
      }, anchorHoldMs(get().speed));
    };

    const runSweep = () => {
      lastTs = 0;
      const step = (ts: number) => {
        if (!lastTs) lastTs = ts;
        const dt = Math.min((ts - lastTs) / 1000, MAX_FRAME_SECONDS);
        lastTs = ts;
        // Live reads each tick — duration/rate/speed stay correct across
        // same-trace data changes and speed switches mid-playback.
        const { traceDuration, playheadSec, speed } = get();
        const nextSec = playheadSec + dt * playbackRate(traceDuration) * speed;
        if (nextSec >= traceDuration) {
          positionPlayhead(traceDuration, playheadSec);
          finishSweep();
          return;
        }
        positionPlayhead(nextSec, playheadSec);
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    };

    return {
      traceDuration: 0,
      nodeWindows: [],
      rawNodeWindows: [],
      speed: 1,
      playheadSec: 0,
      isPlaying: false,
      showPlayhead: false,
      phase: "idle",
      traceCompleted: false,
      activeIds: EMPTY_ACTIVE_IDS,
      actions: {
        play: () => {
          const { traceDuration, playheadSec } = get();
          if (traceDuration <= 0) return;
          haltClocks();
          set({ showPlayhead: true, isPlaying: true });
          // Resuming from a paused mid-sweep position replays neither anchor:
          // the start beat belongs to a run played from the top.
          const atEnd = playheadSec >= traceDuration - END_EPSILON_SECONDS;
          if (!atEnd && playheadSec > 0) {
            set({ phase: "sweep" });
            runSweep();
            return;
          }
          // Start anchor: hold at the origin with nothing else lit, so
          // __start__ has the graph to itself, then sweep from 0.
          set({
            phase: "start",
            playheadSec: 0,
            activeIds: EMPTY_ACTIVE_IDS,
          });
          holdTimer = setTimeout(() => {
            holdTimer = null;
            set({ phase: "sweep" });
            positionPlayhead(0);
            runSweep();
          }, anchorHoldMs(get().speed));
        },
        pause,
        stop: () => {
          haltClocks();
          set({
            playheadSec: 0,
            isPlaying: false,
            showPlayhead: false,
            phase: "idle",
            activeIds: EMPTY_ACTIVE_IDS,
          });
        },
        seekToSec: (sec) => {
          haltClocks();
          set({ isPlaying: false, showPlayhead: true, phase: "idle" });
          positionPlayhead(sec);
        },
        setSpeed: (speed) => {
          const { rawNodeWindows, traceDuration, showPlayhead } = get();
          set({
            speed,
            nodeWindows: padActivationWindows(
              rawNodeWindows,
              traceDuration,
              speed,
            ),
          });
          // Re-derive the glow for the re-padded windows; a running RAF loop
          // picks the new rate up on its next live read.
          if (showPlayhead) positionPlayhead(get().playheadSec);
        },
        syncTrace: ({ traceDuration, nodeWindows, traceCompleted, hard }) => {
          const padded = padActivationWindows(
            nodeWindows,
            traceDuration,
            get().speed,
          );
          if (hard) {
            // A different trace loaded — reset playback entirely (the speed
            // multiplier survives; it's a user preference).
            haltClocks();
            set({
              traceDuration,
              nodeWindows: padded,
              rawNodeWindows: nodeWindows,
              traceCompleted,
              playheadSec: 0,
              isPlaying: false,
              showPlayhead: false,
              phase: "idle",
              activeIds: EMPTY_ACTIVE_IDS,
            });
            return;
          }
          // Same trace, new geometry (level filter, refetch): re-clamp the
          // playhead and recompute the glow; playback (live-reading get())
          // continues seamlessly at the new rate. traceCompleted re-reads too,
          // so a run that finishes mid-playback earns its __end__ anchor.
          set({
            traceDuration,
            nodeWindows: padded,
            rawNodeWindows: nodeWindows,
            traceCompleted,
          });
          if (get().showPlayhead) positionPlayhead(get().playheadSec);
        },
      },
    };
  });
}
