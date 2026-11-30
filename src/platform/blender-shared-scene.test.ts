import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { threeCameraRange, threeCameraTracks } from "../../scripts/fixtures/three-camera-shot";
import { threeProfile } from "../../scripts/fixtures/three-scene-pixels";
import type { ProjectDocument } from "../contracts/project";
import { prepareBlenderSharedShot } from "../renderers/blender/blender-shared-scene";
import { hashProject } from "./project-snapshots";

function request() {
  const project = JSON.parse(readFileSync(new URL("../../examples/three-static-scene.json", import.meta.url), "utf8")) as ProjectDocument;
  project.animationTracks = structuredClone(threeCameraTracks);
  return { project, snapshotHash: hashProject(project), revisionId: project.revisions.at(-1)!.id, profile: threeProfile, ...threeCameraRange };
}

test("the shared Blender scene samples the trimmed source, not a new camera starting at frame zero", () => {
  const original = request(), copy = structuredClone(original);
  const { schemaVersion, model, cameraFrames } = prepareBlenderSharedShot(original);
  assert.equal(schemaVersion, "1.0.0");
  assert.deepEqual(model.range, { startFrame: 6, durationFrames: 42 });
  assert.deepEqual(model.profile, threeProfile);
  assert.deepEqual(model.meshes.map(mesh => mesh.geometry.primitive), ["box", "sphere"]);
  assert.equal(cameraFrames.length, 42);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} should match ${b}`);
  near(cameraFrames[0].position[0], 1.15 * 6 / 23);
  near(cameraFrames[17].position[0], 1.15);
  near(cameraFrames[17].rotationRadians[1], 0);
  near(cameraFrames[41].rotationRadians[1], 14 * Math.PI / 180);
  cameraFrames[0].position[0] = 0;
  model.meshes[0].material.color = "#000000";
  assert.deepEqual(original, copy);
});

test("the shared shot rejects stale content and unsupported camera animation before running Blender", () => {
  const original = request();
  assert.throws(() => prepareBlenderSharedShot({ ...original, snapshotHash: "0".repeat(64) }),
    { code: "THREE_STATIC_INVALID_SNAPSHOT" });
  original.project.animationTracks[0].targetProperty = "transform.scale";
  assert.throws(() => prepareBlenderSharedShot({ ...original, snapshotHash: hashProject(original.project) }),
    { code: "THREE_STATIC_UNSUPPORTED_ANIMATION" });
});
