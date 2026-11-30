import type { DeliveryProfile, DeliveryRange } from "./creative-delivery";
import type { RetainedShotSegment } from "./retained-shot-segment";

export const SHOT_CUT_VERSION = "1.0.0" as const;

export interface ShotCutSpan {
  segmentId: string;
  projectId: string;
  source: RetainedShotSegment["source"];
  renderer: RetainedShotSegment["renderer"];
  mediaArtifactId: string;
  /** Half-open range in the output, not in the source snapshot. */
  output: DeliveryRange;
}

/** P2.4-B appends two complete segments. There are no placement or trim controls yet. */
export interface ShotCutPlan {
  schemaVersion: typeof SHOT_CUT_VERSION;
  profile: DeliveryProfile;
  durationFrames: number;
  spans: [ShotCutSpan, ShotCutSpan];
}

export interface ShotCutFrame {
  outputFrame: number;
  segmentId: string;
  mediaFrame: number;
  sourceFrame: number;
}

export interface ShotCutReport {
  plan: ShotCutPlan;
  media: {
    mediaType: "video/mp4";
    codec: "h264";
    sampleEntry: "avc3";
    pixelFormat: "yuv420p";
    silent: true;
    contentHash: string;
    sizeBytes: number;
    frameCount: number;
    durationSeconds: number;
    timescale: number;
  };
  verification: {
    mode: "stream-copy";
    allDecodedFramesMatch: true;
    /** SHA-256 over the decoded RGB bytes of each frame, in output order. */
    rgbFrameHashes: string[];
    seam: {
      before: ShotCutFrame & { rgbHash: string };
      after: ShotCutFrame & { rgbHash: string };
    };
  };
}

export const SHOT_CUT_EDIT_VERSION = "1.1.0" as const;

/** Entries are placed in array order. Trim coordinates are local to the retained MP4. */
export interface ShotCutEditEntry {
  segmentId: string;
  /** Half-open selection [startFrame, startFrame + durationFrames) in retained media frames. */
  trim: DeliveryRange;
}

export interface ShotCutEditSpan extends ShotCutSpan {
  trim: DeliveryRange;
}

export interface ShotCutEditPlan extends Omit<ShotCutPlan, "schemaVersion" | "spans"> {
  schemaVersion: typeof SHOT_CUT_EDIT_VERSION;
  spans: [ShotCutEditSpan, ShotCutEditSpan];
}

export interface ShotCutEditReport {
  plan: ShotCutEditPlan;
  media: Omit<ShotCutReport["media"], "sampleEntry"> & { sampleEntry: "avc1" };
  verification: Omit<ShotCutReport["verification"], "mode"> & { mode: "lossless-reencode" };
}

export const MULTI_ENGINE_SHOT_CUT_VERSION = "1.2.0" as const;

/** P2.4-D adds a third retained source without changing the B and C report versions. */
export interface MultiEngineShotCutPlan extends Omit<ShotCutEditPlan, "schemaVersion" | "spans"> {
  schemaVersion: typeof MULTI_ENGINE_SHOT_CUT_VERSION;
  spans: [ShotCutEditSpan, ShotCutEditSpan, ShotCutEditSpan];
}

export interface MultiEngineShotCutReport {
  plan: MultiEngineShotCutPlan;
  media: ShotCutEditReport["media"];
  verification: Omit<ShotCutEditReport["verification"], "seam"> & {
    seams: [ShotCutEditReport["verification"]["seam"], ShotCutEditReport["verification"]["seam"]];
  };
}

export interface ShotCutReplacement {
  /** Zero-based placement ordinal, not a source or output frame number. */
  spanIndex: number;
  segmentId: string;
}

export interface ShotCutReplacementLineage {
  baseCutId: string;
  spanIndex: number;
  originalSegmentId: string;
  replacementSegmentId: string;
}

/** The placement and frame-evidence format is unchanged. A variant adds only lineage. */
export interface RetainedShotCutReport extends MultiEngineShotCutReport {
  replacement?: ShotCutReplacementLineage;
}
