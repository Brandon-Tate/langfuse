/**
 * PlaybackControls - transport for the trace playhead, in the navigation
 * header: explicit play and pause buttons, a speed selector, a seek slider,
 * and stop. The slider doubles as the "where are we in the trace" indicator
 * (it replaced an earlier progress ring around the play button) and scrubs:
 * dragging seeks the playhead — pausing while the pointer is down, resuming
 * on release if playback was running when the drag started.
 *
 * Shown only when there is something to WATCH play: the timeline view (the
 * sweeping playhead) or a visible graph panel (the node glow). In the default
 * tree view without a graph the transport is hidden — the row glow alone
 * isn't a playback surface — but it never disappears while a playhead is
 * actively placed, so an in-flight playback keeps its controls across view
 * switches.
 *
 * The slider position is driven imperatively off the playhead position feed,
 * so it tracks at 60fps without re-rendering (only the play/pause disabled
 * states flip, via the isPlaying selector).
 */

import { useEffect, useRef } from "react";
import { Pause, Play, Square } from "lucide-react";
import { StringParam, useQueryParam } from "use-query-params";
import { Button } from "@/src/components/ui/button";
import {
  usePlayhead,
  useIsPlaying,
  useShowPlayhead,
  usePlaybackSpeed,
} from "@/src/features/traces/contexts/PlayheadContext";
import { type PlaybackSpeed } from "@/src/features/traces/stores/playheadStore";
import { useTraceData } from "@/src/features/traces/contexts/TraceDataContext";
import { useTraceGraphData } from "@/src/features/traces/contexts/TraceGraphDataContext";
import { useSearch } from "@/src/features/traces/contexts/SearchContext";
import { useViewPreferences } from "@/src/features/traces/contexts/ViewPreferencesContext";

// Click order for the speed button: slowing down is the common ask, so the
// first clicks from 1× step down; 2× closes the cycle for long traces.
const SPEED_CYCLE: PlaybackSpeed[] = [1, 0.5, 0.25, 2];
const SPEED_LABELS: Record<PlaybackSpeed, string> = {
  0.25: "¼×",
  0.5: "½×",
  1: "1×",
  2: "2×",
};

export function PlaybackControls() {
  const { traceDuration } = useTraceData();
  const { isGraphViewAvailable, isLoading: isGraphDataLoading } =
    useTraceGraphData();
  const { showGraph } = useViewPreferences();
  const { searchQuery } = useSearch();
  const [viewMode] = useQueryParam("view", StringParam);
  const {
    play,
    pause,
    stop,
    setSpeed,
    seekToSec,
    getPlayheadSec,
    subscribePosition,
  } = usePlayhead();
  const isPlaying = useIsPlaying();
  const showPlayhead = useShowPlayhead();
  const speed = usePlaybackSpeed();
  const sliderRef = useRef<HTMLInputElement>(null);
  // Scrub lifecycle: while the pointer is down the position feed must not
  // fight the thumb, and on release playback resumes iff it was running.
  const isScrubbingRef = useRef(false);
  const wasPlayingBeforeScrubRef = useRef(false);

  // Track the playhead on the slider imperatively (no re-render per frame).
  useEffect(() => {
    const apply = (sec: number) => {
      if (!isScrubbingRef.current && sliderRef.current) {
        sliderRef.current.value = String(sec);
      }
    };
    apply(getPlayheadSec());
    return subscribePosition(apply);
  }, [getPlayheadSec, subscribePosition]);

  // A playback surface exists in the timeline view (unless a search query has
  // replaced it with the search list) or when the graph panel renders — a
  // COLLAPSED panel still counts (the surface is one click away; hiding the
  // transport when the user collapses the panel would make it undiscoverable),
  // and a pending graph query counts too, so graph-eligible traces don't get a
  // transport pop-in after first load. An actively-placed playhead keeps its
  // controls regardless.
  const isSearching = searchQuery.trim().length > 0;
  const hasPlaybackSurface =
    (viewMode === "timeline" && !isSearching) ||
    (showGraph && (isGraphViewAvailable || isGraphDataLoading));
  if (traceDuration <= 0 || (!hasPlaybackSurface && !showPlayhead)) {
    return null;
  }

  const endScrub = () => {
    if (!isScrubbingRef.current) return;
    isScrubbingRef.current = false;
    if (wasPlayingBeforeScrubRef.current) {
      wasPlayingBeforeScrubRef.current = false;
      play();
    }
  };

  return (
    <div className="ml-1 flex shrink-0 flex-row items-center gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={play}
        disabled={isPlaying}
        title="Play trace over time"
        aria-label="Play trace over time"
        className="h-7 w-7"
      >
        <Play className="h-3 w-3 translate-x-px" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={pause}
        disabled={!isPlaying}
        title="Pause playback"
        aria-label="Pause playback"
        className="h-7 w-7"
      >
        <Pause className="h-3 w-3" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => {
          const index = SPEED_CYCLE.indexOf(speed);
          setSpeed(SPEED_CYCLE[(index + 1) % SPEED_CYCLE.length]);
        }}
        title={`Playback speed ${SPEED_LABELS[speed]} — click to change`}
        aria-label={`Playback speed ${SPEED_LABELS[speed]}, click to change`}
        className="h-7 w-7 text-[11px] font-bold tabular-nums"
      >
        {SPEED_LABELS[speed]}
      </Button>
      <input
        ref={sliderRef}
        type="range"
        min={0}
        max={traceDuration}
        step="any"
        defaultValue={getPlayheadSec()}
        onPointerDown={() => {
          isScrubbingRef.current = true;
          wasPlayingBeforeScrubRef.current = isPlaying;
        }}
        onPointerUp={endScrub}
        onPointerCancel={endScrub}
        onInput={(event) => {
          // Keyboard arrows also land here (no pointer lifecycle): each step
          // seeks and pauses, matching the timeline scale's seek semantics.
          seekToSec(Number(event.currentTarget.value));
        }}
        title="Drag to move through the trace"
        aria-label="Seek position in trace"
        className="h-1 w-24 cursor-pointer"
        style={{ accentColor: "hsl(var(--primary-accent))" }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={stop}
        title="Stop playback"
        aria-label="Stop playback"
        className="h-7 w-7"
      >
        <Square className="h-2.5 w-2.5" />
      </Button>
    </div>
  );
}
