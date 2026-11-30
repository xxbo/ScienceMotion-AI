import { ProjectGraphRendererError, type ProjectGraphVideoRequest } from "../../contracts/renderer";
import { prepareThreeCameraScene, type ThreeCameraPose, type ThreeStaticScene } from "../three/three-static-scene";

export interface BlenderSharedShotInput {
  schemaVersion: "1.0.0";
  model: ThreeStaticScene;
  /** Poses sampled at model.range.startFrame + the output ordinal, in source XYZ radians. */
  cameraFrames: ThreeCameraPose[];
}

/** Reuse the approved 3D subset and camera sampler, not the Three.js drawing implementation. */
export function prepareBlenderSharedShot(request: ProjectGraphVideoRequest): BlenderSharedShotInput {
  const { model, cameraAt } = prepareThreeCameraScene(request);
  if (model.profile.width !== 640 || model.profile.height !== 360 || model.profile.fps !== 24 ||
      model.range.durationFrames > 48 || model.meshes.length > 2 || model.lights.length > 2)
    throw new ProjectGraphRendererError("BLENDER_SHARED_SHOT_LIMIT", "The shared Blender study allows at most 48 frames at 640×360 and 24 fps, with up to two meshes and two lights.");
  const cameraFrames = Array.from({ length: model.range.durationFrames }, (_, index) => {
    const pose = cameraAt?.(model.range.startFrame + index) ?? model.camera;
    return { position: [...pose.position], rotationRadians: [...pose.rotationRadians] } satisfies ThreeCameraPose;
  });
  return { schemaVersion: "1.0.0", model, cameraFrames };
}
