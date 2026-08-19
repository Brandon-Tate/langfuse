/**
 * GraphPlaybackBar - video-player-style transport overlaid on the bottom of
 * the agent graph canvas: play/pause toggle, a wide seek bar with error tick
 * marks, and an elapsed/total readout.
 *
 * The ticks mark where ERROR-level observations start, so failures are
 * findable by eye and reachable by scrubbing straight to the tick.
 *
 * The graph is where playback is actually watched, so this puts control and
 * picture in one place — and at canvas width the seek bar is an order of
 * magnitude finer than the header transport's compact slider. Both drive the
 * same playhead store, so the two transports can never disagree.
 *
 * Scrub mechanics come from usePlayheadScrubber (shared with the header
 * transport); the readout is driven imperatively off the position feed, so
 * nothing here re-renders per frame — only the play/pause icon flips.
 */

import { useEffect, useMemo, useRef } from "react";
import { Pause, Play } from "lucide-react";
import { Button } from "@/src/components/ui/button";
import {
  usePlayhead,
  useIsPlaying,
  usePlayheadScrubber,
} from "@/src/features/traces/contexts/PlayheadContext";
import { useTraceData } from "@/src/features/traces/contexts/TraceDataContext";

function formatSec(sec: number): string {
  if (sec >= 60) {
    const minutes = Math.floor(sec / 60);
    const seconds = Math.floor(sec % 60);
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
  }
  return `${sec.toFixed(1)}s`;
}

export function GraphPlaybackBar() {
  const { roots, traceStartTime, traceDuration } = useTraceData();
  const { play, pause, getPlayheadSec, subscribePosition } = usePlayhead();
  const isPlaying = useIsPlaying();
  const { sliderRef, beginScrub, endScrub, onInput } = usePlayheadScrubber();
  const readoutRef = useRef<HTMLSpanElement>(null);

  // Start positions of ERROR-level observations as track fractions, deduped
  // to 0.1% so stacked errors render one tick (which also bounds the count).
  // Same iterative tree walk as buildNodeWindows, skipping the TRACE wrapper.
  const errorMarks = useMemo(() => {
    if (traceDuration <= 0) {
      return [];
    }
    const originMs = traceStartTime.getTime();
    const fractions = new Set<number>();
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      for (const child of node.children) stack.push(child);
      if (node.type === "TRACE" || node.level !== "ERROR") continue;
      const startSec = (node.startTime.getTime() - originMs) / 1000;
      const frac = Math.min(1, Math.max(0, startSec / traceDuration));
      fractions.add(Math.round(frac * 1000) / 1000);
    }
    return [...fractions];
  }, [roots, traceStartTime, traceDuration]);

  useEffect(() => {
    const apply = (sec: number) => {
      if (readoutRef.current) {
        readoutRef.current.textContent = `${formatSec(sec)} / ${formatSec(traceDuration)}`;
      }
    };
    apply(getPlayheadSec());
    return subscribePosition(apply);
  }, [traceDuration, getPlayheadSec, subscribePosition]);

  if (traceDuration <= 0) {
    return null;
  }

  return (
    <div className="bg-background/80 absolute inset-x-3 bottom-2 z-10 flex items-center gap-2 rounded-md border px-2 py-1 backdrop-blur">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={isPlaying ? pause : play}
        title={isPlaying ? "Pause playback" : "Play trace over time"}
        aria-label={isPlaying ? "Pause playback" : "Play trace over time"}
        className="h-6 w-6 shrink-0"
      >
        {isPlaying ? (
          <Pause className="h-3 w-3" />
        ) : (
          <Play className="h-3 w-3 translate-x-px" />
        )}
      </Button>
      <div className="relative flex h-4 min-w-0 flex-1 items-center">
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={traceDuration}
          step="any"
          defaultValue={getPlayheadSec()}
          onPointerDown={beginScrub}
          onPointerUp={endScrub}
          onPointerCancel={endScrub}
          onInput={onInput}
          title="Drag to move through the trace"
          aria-label="Seek position in trace"
          className="h-1 w-full cursor-pointer"
          style={{ accentColor: "hsl(var(--primary-accent))" }}
        />
        {errorMarks.length > 0 && (
          // Inset by ~half the native thumb width so tick positions line up
          // with where the thumb actually lands for that fraction. Decorative
          // and click-through: scrubbing over a tick stays uninterrupted.
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-[7px] inset-y-0"
          >
            {errorMarks.map((frac) => (
              <span
                key={frac}
                className="bg-destructive absolute top-1/2 h-2.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{ left: `${frac * 100}%` }}
              />
            ))}
          </div>
        )}
      </div>
      <span
        ref={readoutRef}
        className="text-muted-foreground shrink-0 text-[10px] tabular-nums"
      />
    </div>
  );
}
