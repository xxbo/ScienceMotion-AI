import type { DeliveryProfile, DeliveryRange } from "./creative-delivery";
import type { RenderJobSubmission } from "./render-job";

export const RETAINED_SHOT_SEGMENT_VERSION = "1.0.0" as const;
export const STANDALONE_SHOT_SEGMENT_VERSION = "1.1.0" as const;

/** Immutable one-source export. It does not choose a position, trim or transition in an edit. */
interface RetainedShotSegmentBase {
  projectId: string;
  source: {
    snapshot: RenderJobSubmission["snapshot"] & { artifactId: string };
    scope: { kind: "sequence" | "scene"; id: string };
    /** Half-open source-frame interval. Media frame zero is startFrame. */
    range: DeliveryRange;
  };
  renderer: RenderJobSubmission["renderer"];
  profile: DeliveryProfile;
  media: {
    artifactId: string;
    contentHash: string;
    sizeBytes: number;
    mediaType: "video/mp4";
    codec: "h264";
    pixelFormat: "yuv420p";
    frameCount: number;
    silent: true;
  };
}

export interface RenderJobRetainedShotSegment extends RetainedShotSegmentBase {
  schemaVersion: typeof RETAINED_SHOT_SEGMENT_VERSION;
  origin: { kind: "render-job"; jobId: string; inputHash: string };
}

export interface StandaloneRetainedShotSegment extends RetainedShotSegmentBase {
  schemaVersion: typeof STANDALONE_SHOT_SEGMENT_VERSION;
  origin: { kind: "standalone"; inputHash: string; evidenceHash: string };
}

export type RetainedShotSegment = RenderJobRetainedShotSegment | StandaloneRetainedShotSegment;

/** Trusted, verified local producer evidence. No claim of a Host job or public tool authorization. */
export interface StandaloneShotSegmentReceipt {
  schemaVersion: "1.0.0";
  status: "passed";
  projectId: string;
  snapshot: Omit<RetainedShotSegment["source"]["snapshot"], "artifactId">;
  scope: RetainedShotSegment["source"]["scope"];
  profile: DeliveryProfile;
  range: DeliveryRange;
  renderer: RetainedShotSegment["renderer"];
  inputHash: string;
  evidenceHash: string;
  media: Pick<RetainedShotSegment["media"], "contentHash" | "sizeBytes"> & { rgbHash: string };
}
