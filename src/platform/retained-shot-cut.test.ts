import assert from "node:assert/strict";
import test from "node:test";
import type { RetainedShotSegment } from "../contracts/retained-shot-segment";
import { InMemoryArtifactReferenceStore, LocalArtifactLifecycleManager } from "./artifact-lifecycle";
import { InMemoryArtifactStore } from "./artifact-store";
import { planShotReplacement, RetainedShotCutStore } from "./retained-shot-cut";
import { planMultiEngineShotCut } from "./shot-cut";

function setup() {
  const artifacts = new InMemoryArtifactStore(), refs = new InMemoryArtifactReferenceStore();
  const lifecycle = new LocalArtifactLifecycleManager(artifacts, refs);
  const segments = { read: async () => { throw new Error("Cut recovery must not read a source"); } };
  return { artifacts, lifecycle, cuts: new RetainedShotCutStore(artifacts, lifecycle, segments) };
}

test("a cut does not reopen arbitrary stored bytes without a committed owner", async () => {
  const { cuts, artifacts } = setup();
  const uncommitted = await artifacts.put({ bytes: Buffer.from("{}\n"), kind: "data", mediaType: "application/json" });
  await assert.rejects(() => cuts.read(uncommitted.id), { code: "RETAINED_SHOT_CUT_MISSING" });
  await assert.rejects(() => cuts.read("untrusted.mp4"), { code: "RETAINED_SHOT_CUT_INTEGRITY" });
});

test("a valid content address and report ref do not admit an invalid plan or evidence", async () => {
  const { cuts, artifacts, lifecycle } = setup();
  const fake = await artifacts.put({ bytes: Buffer.from('{"plan":{"schemaVersion":"1.2.0"}}\n'),
    kind: "data", mediaType: "application/json" });
  await lifecycle.attach({ artifactId: fake.id, ownerType: "shot-cut", ownerId: fake.id, role: "report" });
  await assert.rejects(() => cuts.read(fake.id), { code: "RETAINED_SHOT_CUT_INTEGRITY" });
});

const hash = (digit: string) => digit.repeat(64);
const id = (digit: string) => "sha256:" + hash(digit);
const source = {
  snapshot: { id: "study", revisionId: "original-camera-move", contentHash: hash("c"), artifactId: id("d") },
  scope: { kind: "sequence" as const, id: "sequence" },
  range: { startFrame: 6, durationFrames: 42 },
};
const profile = { width: 640, height: 360, fps: 24 };
function retained(digit: string, renderer: string): { id: string; segment: RetainedShotSegment } {
  return { id: id(digit), segment: { schemaVersion: "1.0.0", projectId: "project", source: structuredClone(source),
    renderer: { id: renderer, version: "1.0.0" }, profile: { ...profile },
    origin: { kind: "render-job", jobId: "job-" + digit, inputHash: hash(digit) },
    media: { artifactId: id(digit), contentHash: hash(digit), sizeBytes: 4000, mediaType: "video/mp4",
      codec: "h264", pixelFormat: "yuv420p", silent: true, frameCount: 42 } } };
}
const original = retained("a", "three-js");
const alternate = retained("b", "blender");
const originalEdit = [0, 14, 28].map(startFrame => ({ segmentId: original.id, trim: { startFrame, durationFrames: 14 } }));
const choice = { spanIndex: 1, segmentId: alternate.id };
const basePlan = () => planMultiEngineShotCut([original], originalEdit);

test("replace only the chosen placement and copy every local trim without changing the base", () => {
  const base = basePlan(), before = structuredClone(base);
  const edit = planShotReplacement(base, choice, alternate);
  assert.deepEqual(edit, [originalEdit[0], { ...originalEdit[1], segmentId: alternate.id }, originalEdit[2]]);
  edit[0].trim.startFrame = 4;
  edit[1].trim.durationFrames = 3;
  assert.deepEqual(base, before);
});

test("an alternate cannot resize, retime, change the source interval or substitute a different snapshot", () => {
  const base = basePlan();
  for (const candidate of [{ ...profile, fps: 25 }, { ...profile, width: 1280 }]) {
    assert.throws(() => planShotReplacement(base, choice, { ...alternate, segment: { ...alternate.segment, profile: candidate } }),
      { code: "SHOT_CUT_REPLACEMENT_PROFILE" });
  }
  for (const binding of [
    { ...source, snapshot: { ...source.snapshot, revisionId: "different-revision" } },
    { ...source, snapshot: { ...source.snapshot, artifactId: id("e") } },
    { ...source, scope: { kind: "scene" as const, id: "other" } },
    { ...source, range: { ...source.range, startFrame: 7 } },
  ]) {
    assert.throws(() => planShotReplacement(base, choice, { ...alternate, segment: { ...alternate.segment, source: binding } }),
      { code: "SHOT_CUT_REPLACEMENT_SOURCE" });
  }
});

test("an invalid replacement placement is rejected before opening the base or reading any source", async () => {
  const { cuts } = setup(), base = basePlan();
  await assert.rejects(() => cuts.replaceShot(id("0"), { ...choice, spanIndex: 1.5 }), { code: "SHOT_CUT_REPLACEMENT_INPUT" });
  assert.throws(() => planShotReplacement(base, { spanIndex: 1, segmentId: original.id }, original),
    { code: "SHOT_CUT_REPLACEMENT_INPUT" });
  assert.throws(() => planShotReplacement(base, choice, original), { code: "SHOT_CUT_REPLACEMENT_INPUT" });
  await assert.rejects(() => cuts.replaceShot(id("0"), choice), { code: "RETAINED_SHOT_CUT_MISSING" });
});
