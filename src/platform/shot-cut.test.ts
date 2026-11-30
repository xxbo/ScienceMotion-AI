import assert from "node:assert/strict";
import test from "node:test";
import type { RetainedShotSegment } from "../contracts/retained-shot-segment";
import type { RetainedShotSegmentStore } from "./retained-shot-segment";
import {
  assembleShotCut, assembleShotCutEdit, assertShotCutFrames, locateShotCutEditFrame, locateShotCutFrame, planShotCut,
  planShotCutEdit, locateMultiEngineShotCutFrame, planMultiEngineShotCut,
} from "./shot-cut";

const h = (digit: string) => digit.repeat(64);
const id = (digit: string) => "sha256:" + h(digit);

function retained(digit: string, startFrame: number, durationFrames: number, renderer: string) {
  const segment: RetainedShotSegment = {
    schemaVersion: "1.0.0", projectId: "project",
    source: { snapshot: { id: "snapshot-" + digit, artifactId: id(digit), revisionId: "revision", contentHash: h(digit) },
      scope: { kind: "scene", id: "scene-" + digit }, range: { startFrame, durationFrames } },
    origin: { kind: "render-job", jobId: "job-" + digit, inputHash: h(digit) },
    renderer: { id: renderer, version: "1.0.0" },
    profile: { width: 640, height: 360, fps: 25 },
    media: { artifactId: id(digit), contentHash: h(digit), sizeBytes: 8000, mediaType: "video/mp4",
      codec: "h264", pixelFormat: "yuv420p", frameCount: durationFrames, silent: true },
  };
  return { id: id(digit), segment };
}
const left = retained("a", 7, 3, "remotion"), right = retained("b", 21, 2, "three");
const check = (code: string) => ({ code: "SHOT_CUT_" + code });
const request = [left, right];

test("a cut keeps its supplied order and maps the half-open seam to the two source clocks", () => {
  const plan = planShotCut(request);
  assert.deepEqual(plan.spans.map(span => span.output), [{ startFrame: 0, durationFrames: 3 }, { startFrame: 3, durationFrames: 2 }]);
  assert.equal(plan.durationFrames, 5);
  assert.deepEqual([locateShotCutFrame(plan, 2), locateShotCutFrame(plan, 3)], [
    { outputFrame: 2, segmentId: left.id, mediaFrame: 2, sourceFrame: 9 },
    { outputFrame: 3, segmentId: right.id, mediaFrame: 0, sourceFrame: 21 },
  ]);
  assert.equal(locateShotCutFrame(plan, 4).sourceFrame, 22);
  assert.throws(() => locateShotCutFrame(plan, 5), check("RANGE"));
  assert.throws(() => locateShotCutFrame(plan, 1.5), check("RANGE"));
  plan.spans[0].source.range.startFrame = 0;
  assert.equal(left.segment.source.range.startFrame, 7);
});

test("a cut does not implicitly resize, retime or accept an unbounded span list", () => {
  for (const profile of [{ ...right.segment.profile, fps: 30 }, { ...right.segment.profile, width: 1280 }])
    assert.throws(() => planShotCut([left, { ...right, segment: { ...right.segment, profile } }]), check("PROFILE"));
  assert.throws(() => planShotCut([left]), check("INPUT"));
  assert.throws(() => planShotCut([left, right, left]), check("INPUT"));
  assert.throws(() => planShotCut([left, { ...right, id: "local.mp4" }]), check("INPUT"));
});

test("decoded ordinals catch a shifted or repeated seam even with the correct frame count", () => {
  const plan = planShotCut(request), expected = [["a0", "a1", "a2"], ["b0", "b1"]];
  assert.doesNotThrow(() => assertShotCutFrames(plan, expected, expected.flat()));
  assert.throws(() => assertShotCutFrames(plan, expected, ["a0", "a1", "a2", "a2", "b0"]), /output frame 3/);
  assert.throws(() => assertShotCutFrames(plan, expected, ["b0", "b1", "a0", "a1", "a2"]), /output frame 0/);
  assert.throws(() => assertShotCutFrames(plan, expected, ["a0", "a1", "a2", "b0"]), check("FRAMES"));
});

test("missing or misbound retained IDs fail before the assembly process can start", async () => {
  const missing = { read: async () => { throw new Error("segment not retained"); } };
  await assert.rejects(() => assembleShotCut(missing, request.map(item => item.id)), /not retained/);
  const wrong: Pick<RetainedShotSegmentStore, "read"> = {
    read: async () => ({ record: { id: right.id } } as Awaited<ReturnType<RetainedShotSegmentStore["read"]>>),
  };
  await assert.rejects(() => assembleShotCut(wrong, request.map(item => item.id)), check("SOURCE"));
});

test("a cancelled cut does not load any retained bytes", async () => {
  const abort = new AbortController();
  abort.abort(new Error("stop"));
  const store = { read: async () => { assert.fail("read should not start"); } };
  await assert.rejects(() => assembleShotCut(store, request.map(item => item.id), abort.signal), /stop/);
});

test("a reversed edit keeps full source bindings while mapping its local half-open trims", () => {
  const edit = [
    { segmentId: right.id, trim: { startFrame: 1, durationFrames: 1 } },
    { segmentId: left.id, trim: { startFrame: 1, durationFrames: 2 } },
  ];
  const original = structuredClone(request);
  const plan = planShotCutEdit(request, edit);
  assert.equal(plan.schemaVersion, "1.1.0");
  assert.equal(plan.durationFrames, 3);
  assert.deepEqual(plan.spans.map(s => s.segmentId), [right.id, left.id]);
  assert.deepEqual(plan.spans.map(s => s.source), [right.segment.source, left.segment.source]);
  assert.deepEqual(plan.spans.map(s => s.output), [{ startFrame: 0, durationFrames: 1 }, { startFrame: 1, durationFrames: 2 }]);
  assert.deepEqual([0, 1, 2].map(i => locateShotCutEditFrame(plan, i)), [
    { outputFrame: 0, segmentId: right.id, mediaFrame: 1, sourceFrame: 22 },
    { outputFrame: 1, segmentId: left.id, mediaFrame: 1, sourceFrame: 8 },
    { outputFrame: 2, segmentId: left.id, mediaFrame: 2, sourceFrame: 9 },
  ]);
  assert.throws(() => locateShotCutEditFrame(plan, 3), check("RANGE"));
  edit[0].trim.startFrame = 0;
  assert.equal(plan.spans[0].trim.startFrame, 1);
  plan.spans[1].source.range.startFrame = 0;
  assert.deepEqual(request, original);
});

test("shot cut edits reject invalid local trims, unknown IDs and incompatible profiles", () => {
  const second = { segmentId: right.id, trim: { startFrame: 0, durationFrames: 1 } };
  for (const [startFrame, durationFrames] of [[-1, 1], [0, 0], [0.5, 1], [1, 1.5], [3, 1], [2, 2], [1, Number.MAX_SAFE_INTEGER]])
    assert.throws(() => planShotCutEdit(request, [{ segmentId: left.id, trim: { startFrame, durationFrames } }, second]), check("TRIM"));
  const first = { segmentId: left.id, trim: { startFrame: 0, durationFrames: 1 } };
  assert.throws(() => planShotCutEdit(request, [first]), check("INPUT"));
  assert.throws(() => planShotCutEdit(request, [first, { ...second, segmentId: id("c") }]), check("SOURCE"));
  const mismatched = { ...right, segment: { ...right.segment, profile: { ...right.segment.profile, fps: 30 } } };
  assert.throws(() => planShotCutEdit([left, mismatched], [first, second]), check("PROFILE"));
});

test("rejects malformed trims and pre-cancelled edit requests before reading a retained source", async () => {
  const entries = request.map(item => ({ segmentId: item.id, trim: { startFrame: 1, durationFrames: 1 } }));
  const store = { read: async () => { assert.fail("read should not start"); } };
  await assert.rejects(() => assembleShotCutEdit(store, [
    { ...entries[0], trim: { startFrame: -1, durationFrames: 1 } }, entries[1],
  ]), check("TRIM"));
  const abort = new AbortController();
  abort.abort(new Error("cancel edited cut"));
  await assert.rejects(() => assembleShotCutEdit(store, entries, abort.signal), /cancel edited cut/);
});

test("a three-engine cut retains each placement's source and resolves both seams", () => {
  const third = retained("c", 9, 6, "manim");
  const edit = [
    { segmentId: right.id, trim: { startFrame: 0, durationFrames: 2 } },
    { segmentId: third.id, trim: { startFrame: 2, durationFrames: 3 } },
    { segmentId: left.id, trim: { startFrame: 2, durationFrames: 1 } },
  ];
  const plan = planMultiEngineShotCut([left, right, third], edit);
  assert.equal(plan.schemaVersion, "1.2.0");
  assert.deepEqual(plan.spans.map(s => s.renderer.id), ["three", "manim", "remotion"]);
  assert.deepEqual(plan.spans.map(s => s.output), [{ startFrame: 0, durationFrames: 2 },
    { startFrame: 2, durationFrames: 3 }, { startFrame: 5, durationFrames: 1 }]);
  assert.deepEqual([1, 2, 4, 5].map(i => locateMultiEngineShotCutFrame(plan, i)), [
    { outputFrame: 1, segmentId: right.id, mediaFrame: 1, sourceFrame: 22 },
    { outputFrame: 2, segmentId: third.id, mediaFrame: 2, sourceFrame: 11 },
    { outputFrame: 4, segmentId: third.id, mediaFrame: 4, sourceFrame: 13 },
    { outputFrame: 5, segmentId: left.id, mediaFrame: 2, sourceFrame: 9 },
  ]);
  assert.throws(() => locateMultiEngineShotCutFrame(plan, 6), check("RANGE"));
  assert.throws(() => planMultiEngineShotCut([left, right, third], edit.slice(1)), check("INPUT"));
  assert.throws(() => planMultiEngineShotCut([left, right], edit), check("SOURCE"));
  const incompatible = { ...third, segment: { ...third.segment, profile: { ...third.segment.profile, fps: 30 } } };
  assert.throws(() => planMultiEngineShotCut([left, right, incompatible], edit), check("PROFILE"));
});
