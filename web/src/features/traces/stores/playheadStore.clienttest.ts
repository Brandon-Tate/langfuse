// @vitest-environment jsdom

import {
  anchorHoldMs,
  buildNodeWindows,
  computeActiveIds,
  createPlayheadStore,
  isTraceCompleted,
  padActivationWindows,
  playbackRate,
  PLAYBACK_MAX_SECONDS,
  type NodeWindow,
} from "./playheadStore";
import { type TreeNode } from "../types/treeNode";

function makeNode(
  id: string,
  startMs: number,
  endMs: number | null,
  children: TreeNode[] = [],
): TreeNode {
  return {
    id,
    type: "SPAN",
    name: id,
    startTime: new Date(startMs),
    endTime: endMs != null ? new Date(endMs) : null,
    children,
    startTimeSinceTrace: 0,
    startTimeSinceParentStart: null,
    depth: 0,
    childrenDepth: 0,
  } as TreeNode;
}

const ORIGIN = new Date(0);

describe("playbackRate", () => {
  it("plays short traces in real time", () => {
    expect(playbackRate(3)).toBe(1);
    expect(playbackRate(PLAYBACK_MAX_SECONDS)).toBe(1);
  });

  it("compresses long traces to exactly the playback window", () => {
    expect(playbackRate(40)).toBe(40 / PLAYBACK_MAX_SECONDS);
  });
});

describe("buildNodeWindows", () => {
  it("flattens the whole tree into seconds-from-origin windows", () => {
    const roots = [
      makeNode("root", 0, 10_000, [makeNode("child", 2_000, 4_000)]),
    ];
    const windows = buildNodeWindows(roots, ORIGIN);
    const byId = new Map(windows.map((w) => [w.id, w]));
    expect(byId.get("root")).toEqual({ id: "root", startSec: 0, endSec: 10 });
    expect(byId.get("child")).toEqual({ id: "child", startSec: 2, endSec: 4 });
  });

  it("treats a missing endTime as a zero-length window", () => {
    const windows = buildNodeWindows([makeNode("n", 5_000, null)], ORIGIN);
    expect(windows[0]).toEqual({ id: "n", startSec: 5, endSec: 5 });
  });

  it("skips the synthetic TRACE wrapper but keeps its descendants", () => {
    // v3 traces wrap observations in a TRACE root (endTime null) — it must not
    // get an activation window, else padding makes the trace-name row glow
    // briefly at playback start.
    const traceRoot = {
      ...makeNode("trace-t1", 0, null, [makeNode("obs", 1_000, 2_000)]),
      type: "TRACE",
    } as TreeNode;
    const windows = buildNodeWindows([traceRoot], ORIGIN);
    expect(windows.map((w) => w.id)).toEqual(["obs"]);
  });
});

describe("padActivationWindows", () => {
  it("pads zero/short windows to the minimum glow span", () => {
    const windows: NodeWindow[] = [{ id: "n", startSec: 5, endSec: 5 }];
    const [padded] = padActivationWindows(windows, 5); // real-time: rate 1
    expect(padded!.endSec).toBeCloseTo(5.2); // MIN_GLOW_WALL_SECONDS
  });

  it("scales the pad by the compression rate for long traces", () => {
    const windows: NodeWindow[] = [{ id: "n", startSec: 0, endSec: 0 }];
    const [padded] = padActivationWindows(windows, 100); // rate 10
    expect(padded!.endSec).toBeCloseTo(2); // 0.2 wall-clock sec × rate 10
  });

  it("leaves already-long windows untouched (same reference)", () => {
    const w: NodeWindow = { id: "n", startSec: 0, endSec: 9 };
    const [padded] = padActivationWindows([w], 10);
    expect(padded).toBe(w);
  });

  it("scales the pad by the speed multiplier", () => {
    const windows: NodeWindow[] = [{ id: "n", startSec: 0, endSec: 0 }];
    const [padded] = padActivationWindows(windows, 100, 2); // rate 10 × 2×
    expect(padded!.endSec).toBeCloseTo(4); // 0.2 wall-clock sec × rate 10 × 2
  });
});

describe("computeActiveIds", () => {
  const windows: NodeWindow[] = [
    { id: "a", startSec: 0, endSec: 2 },
    { id: "b", startSec: 3, endSec: 3.1 },
    { id: "c", startSec: 5, endSec: 9 },
  ];

  it("point-samples when lo === hi", () => {
    expect([...computeActiveIds(windows, 1, 1)]).toEqual(["a"]);
    expect(computeActiveIds(windows, 4, 4).size).toBe(0);
  });

  it("sweeps the whole interval so short windows can't be skipped", () => {
    // A dropped frame jumping 2.5 → 4.5 still catches b's 100ms window.
    expect([...computeActiveIds(windows, 2.5, 4.5)]).toEqual(["b"]);
  });

  it("includes boundary touches", () => {
    expect(computeActiveIds(windows, 2, 3).has("a")).toBe(true);
    expect(computeActiveIds(windows, 2, 3).has("b")).toBe(true);
  });
});

describe("isTraceCompleted", () => {
  it("is true when every top-level span carries an end time", () => {
    expect(
      isTraceCompleted([makeNode("a", 0, 10_000), makeNode("b", 0, 20_000)]),
    ).toBe(true);
  });

  it("is false when a span never ended", () => {
    // A killed, crashed or still-streaming run — no __end__ anchor.
    expect(
      isTraceCompleted([makeNode("a", 0, 10_000), makeNode("b", 0, null)]),
    ).toBe(false);
  });

  it("looks through the v3 TRACE wrapper to the real spans", () => {
    // The wrapper's own endTime is null on every v3 trace; reading it would
    // report every such run as unfinished.
    const wrapper = {
      ...makeNode("trace-t1", 0, null, [makeNode("obs", 0, 5_000)]),
      type: "TRACE",
    } as TreeNode;
    expect(isTraceCompleted([wrapper])).toBe(true);
  });

  it("is false for an empty trace", () => {
    expect(isTraceCompleted([])).toBe(false);
  });
});

describe("createPlayheadStore actions", () => {
  const windows: NodeWindow[] = [
    { id: "a", startSec: 0, endSec: 4 },
    { id: "b", startSec: 6, endSec: 10 },
  ];

  function seededStore() {
    const store = createPlayheadStore();
    store.getState().actions.syncTrace({
      traceDuration: 10,
      nodeWindows: windows,
      traceCompleted: true,
      hard: true,
    });
    return store;
  }

  it("seekToSec clamps, shows the playhead, pauses, and computes the glow", () => {
    const store = seededStore();
    store.getState().actions.seekToSec(99);
    const s = store.getState();
    expect(s.playheadSec).toBe(10);
    expect(s.showPlayhead).toBe(true);
    expect(s.isPlaying).toBe(false);
    expect([...s.activeIds]).toEqual(["b"]);
  });

  it("keeps the activeIds reference stable when the set is unchanged", () => {
    const store = seededStore();
    store.getState().actions.seekToSec(1);
    const first = store.getState().activeIds;
    store.getState().actions.seekToSec(2); // still only "a"
    expect(store.getState().activeIds).toBe(first);
  });

  it("setSpeed re-pads windows from the raw geometry each time", () => {
    const store = createPlayheadStore();
    store.getState().actions.syncTrace({
      traceDuration: 100,
      nodeWindows: [{ id: "n", startSec: 0, endSec: 0 }],
      traceCompleted: true,
      hard: true,
    });
    store.getState().actions.setSpeed(2);
    expect(store.getState().speed).toBe(2);
    expect(store.getState().nodeWindows[0]!.endSec).toBeCloseTo(4); // 0.2 × 10 × 2
    store.getState().actions.setSpeed(0.5);
    // Derived from raw windows again — not from the previous padding.
    expect(store.getState().nodeWindows[0]!.endSec).toBeCloseTo(1); // 0.2 × 10 × 0.5
  });

  it("speed survives a hard trace reset", () => {
    const store = seededStore();
    store.getState().actions.setSpeed(0.25);
    store.getState().actions.syncTrace({
      traceDuration: 5,
      nodeWindows: [],
      traceCompleted: true,
      hard: true,
    });
    expect(store.getState().speed).toBe(0.25);
  });

  it("stop clears position, glow, and visibility", () => {
    const store = seededStore();
    store.getState().actions.seekToSec(7);
    store.getState().actions.stop();
    const s = store.getState();
    expect(s.playheadSec).toBe(0);
    expect(s.showPlayhead).toBe(false);
    expect(s.activeIds.size).toBe(0);
  });

  it("hard syncTrace resets playback for a new trace", () => {
    const store = seededStore();
    store.getState().actions.seekToSec(7);
    store.getState().actions.syncTrace({
      traceDuration: 5,
      nodeWindows: [{ id: "x", startSec: 0, endSec: 5 }],
      traceCompleted: true,
      hard: true,
    });
    const s = store.getState();
    expect(s.traceDuration).toBe(5);
    expect(s.playheadSec).toBe(0);
    expect(s.showPlayhead).toBe(false);
    expect(s.activeIds.size).toBe(0);
  });

  it("soft syncTrace re-clamps the visible playhead against the new duration", () => {
    const store = seededStore();
    store.getState().actions.seekToSec(9);
    store.getState().actions.syncTrace({
      traceDuration: 6,
      nodeWindows: windows,
      traceCompleted: true,
      hard: false,
    });
    const s = store.getState();
    expect(s.showPlayhead).toBe(true); // playhead survives same-trace churn
    expect(s.playheadSec).toBe(6); // re-clamped to the new duration
  });

  it("opens with the start anchor holding the graph alone", () => {
    vi.useFakeTimers();
    const store = seededStore();
    store.getState().actions.play();
    const opening = store.getState();
    expect(opening.phase).toBe("start");
    expect(opening.isPlaying).toBe(true);
    expect(opening.playheadSec).toBe(0);
    // Nothing else lit: the anchor owns the canvas for the hold.
    expect(opening.activeIds.size).toBe(0);
    vi.advanceTimersByTime(anchorHoldMs(1));
    expect(store.getState().phase).toBe("sweep");
    expect([...store.getState().activeIds]).toEqual(["a"]);
    vi.useRealTimers();
  });

  it("scales the anchor hold by the speed multiplier", () => {
    vi.useFakeTimers();
    const store = seededStore();
    store.getState().actions.setSpeed(2);
    store.getState().actions.play();
    vi.advanceTimersByTime(anchorHoldMs(2));
    expect(store.getState().phase).toBe("sweep");
    vi.useRealTimers();
  });

  it("resuming mid-sweep does not replay the start anchor", () => {
    vi.useFakeTimers();
    const store = seededStore();
    store.getState().actions.seekToSec(5);
    store.getState().actions.play();
    expect(store.getState().phase).toBe("sweep");
    expect(store.getState().playheadSec).toBe(5);
    vi.useRealTimers();
  });

  it("pausing during the start anchor cancels the pending hold", () => {
    vi.useFakeTimers();
    const store = seededStore();
    store.getState().actions.play();
    store.getState().actions.pause();
    expect(store.getState().phase).toBe("idle");
    // A surviving timer would drop playback back into a sweep here.
    vi.advanceTimersByTime(anchorHoldMs(1) * 4);
    expect(store.getState().phase).toBe("idle");
    expect(store.getState().isPlaying).toBe(false);
    vi.useRealTimers();
  });

  it("closes a finished run with the end anchor", () => {
    vi.useFakeTimers();
    const store = createPlayheadStore();
    store.getState().actions.syncTrace({
      traceDuration: 0.05,
      nodeWindows: [{ id: "a", startSec: 0, endSec: 0.05 }],
      traceCompleted: true,
      hard: true,
    });
    store.getState().actions.play();
    vi.advanceTimersByTime(anchorHoldMs(1));
    expect(store.getState().phase).toBe("sweep");
    vi.advanceTimersByTime(200); // sweep a 0.05s trace to its end
    expect(store.getState().phase).toBe("end");
    expect(store.getState().activeIds.size).toBe(0);
    vi.advanceTimersByTime(anchorHoldMs(1));
    expect(store.getState().phase).toBe("idle");
    expect(store.getState().isPlaying).toBe(false);
    vi.useRealTimers();
  });

  it("gives a run that never ended no end anchor", () => {
    vi.useFakeTimers();
    const store = createPlayheadStore();
    store.getState().actions.syncTrace({
      traceDuration: 0.05,
      nodeWindows: [{ id: "a", startSec: 0, endSec: 0.05 }],
      traceCompleted: false,
      hard: true,
    });
    store.getState().actions.play();
    vi.advanceTimersByTime(anchorHoldMs(1));
    vi.advanceTimersByTime(200);
    // Straight to idle — __end__ stays dark, which is the whole signal.
    expect(store.getState().phase).toBe("idle");
    expect(store.getState().isPlaying).toBe(false);
    expect(store.getState().playheadSec).toBeCloseTo(0.05);
    vi.useRealTimers();
  });

  it("play is a no-op without a timeline", () => {
    const store = createPlayheadStore();
    store.getState().actions.syncTrace({
      traceDuration: 0,
      nodeWindows: [],
      traceCompleted: true,
      hard: true,
    });
    store.getState().actions.play();
    expect(store.getState().isPlaying).toBe(false);
  });
});
