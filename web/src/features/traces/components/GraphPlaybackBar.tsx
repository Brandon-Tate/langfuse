/**
 * GraphPlaybackBar - video-player-style transport overlaid on the bottom of
 * the agent graph canvas: play/pause toggle, a wide seek bar, and an
 * elapsed/total readout.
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

import { useEffect, useRef } from "react";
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
  const { traceDuration } = useTraceData();
  const { play, pause, getPlayheadSec, subscribePosition } = usePlayhead();
  const isPlaying = useIsPlaying();
  const { sliderRef, beginScrub, endScrub, onInput } = usePlayheadScrubber();
  const readoutRef = useRef<HTMLSpanElement>(null);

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
        className="h-1 min-w-0 flex-1 cursor-pointer"
        style={{ accentColor: "hsl(var(--primary-accent))" }}
      />
      <span
        ref={readoutRef}
        className="text-muted-foreground shrink-0 text-[10px] tabular-nums"
      />
    </div>
  );
}
