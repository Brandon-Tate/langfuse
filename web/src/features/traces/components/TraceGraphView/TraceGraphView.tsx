/**
 * TraceGraphView wrapper
 *
 * This component wraps the TraceGraphView from features/trace-graph-view/
 * and uses data from GraphDataContext.
 */

import { useCallback } from "react";
import { TraceGraphView as TraceGraphViewComponent } from "@/src/features/trace-graph-view/components/TraceGraphView";
import { type GraphViewMode } from "@/src/features/trace-graph-view/types";
import { useTraceGraphData } from "@/src/features/traces/contexts/TraceGraphDataContext";
import {
  useActiveObservationIds,
  usePlaybackPhase,
} from "@/src/features/traces/contexts/PlayheadContext";
import { useViewPreferences } from "@/src/features/traces/contexts/ViewPreferencesContext";
import { usePostHogClientCapture } from "@/src/features/posthog-analytics/usePostHogClientCapture";
import { useTraceAnalyticsDimensions } from "@/src/features/traces/hooks/useTraceAnalyticsDimensions";
import { useMobileLayoutContextOptional } from "../TraceLayoutMobile";
import { GraphPlaybackBar } from "../GraphPlaybackBar";

export function TraceGraphView() {
  const { agentGraphData, isLoading } = useTraceGraphData();
  const activeObservationIds = useActiveObservationIds();
  // Phase → anchor mapping lives here: the graph feature stays presentational
  // and knows only which anchor node is lit, not what playback is doing.
  const playbackPhase = usePlaybackPhase();
  const activeAnchor =
    playbackPhase === "start" || playbackPhase === "end" ? playbackPhase : null;
  const { graphViewMode, setGraphViewMode } = useViewPreferences();
  const capture = usePostHogClientCapture();
  const analyticsDimensions = useTraceAnalyticsDimensions();
  // Optional (null on desktop): jump to the Info tab when a canvas click selects
  // an observation. The graph writes `?observation=` directly, so the tab effect
  // already covers a genuine change; this also handles cycling a repeated node
  // back to the same id, where the URL param wouldn't change.
  const mobileLayout = useMobileLayoutContextOptional();
  // Analytics live here (not in the feature component) so the feature module
  // stays free of trace-view context dependencies.
  const handleObservationSelect = useCallback(() => {
    capture("trace_detail:node_selected", {
      source: "graph",
      graphViewMode,
      ...analyticsDimensions,
    });
    mobileLayout?.switchToInfoTab();
  }, [capture, graphViewMode, analyticsDimensions, mobileLayout]);
  const handleViewModeChange = useCallback(
    (mode: GraphViewMode) => {
      // Clicking the already-active segment is a no-op — don't count it.
      if (mode !== graphViewMode) {
        capture("trace_detail:graph_mode_switch", {
          graphViewMode: mode,
          ...analyticsDimensions,
        });
      }
      setGraphViewMode(mode);
    },
    [capture, graphViewMode, setGraphViewMode, analyticsDimensions],
  );

  if (isLoading) {
    return (
      <div className="flex h-full w-full items-center justify-center">
        <span className="text-muted-foreground text-sm">Loading graph...</span>
      </div>
    );
  }

  if (agentGraphData.length === 0) {
    return null;
  }

  return (
    // Overlay host: the playback bar floats over the canvas bottom so the
    // graph keeps its full height (see GraphPlaybackBar for why it's here).
    <div className="relative h-full w-full">
      <TraceGraphViewComponent
        agentGraphData={agentGraphData}
        activeObservationIds={activeObservationIds}
        activeAnchor={activeAnchor}
        viewMode={graphViewMode}
        onViewModeChange={handleViewModeChange}
        onObservationSelect={handleObservationSelect}
      />
      <GraphPlaybackBar />
    </div>
  );
}
