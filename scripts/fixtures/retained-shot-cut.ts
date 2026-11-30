import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import type { RenderJobRecord } from "../../src/contracts/render-job";
import type { RetainedShotSegment } from "../../src/contracts/retained-shot-segment";
import { FileSystemArtifactReferenceStore, LocalArtifactLifecycleManager } from "../../src/platform/artifact-lifecycle";
import { FileSystemArtifactStore } from "../../src/platform/artifact-store";
import type { ProjectSnapshot } from "../../src/platform/project-snapshots";
import { RetainedShotSegmentStore } from "../../src/platform/retained-shot-segment";
import { replayProfile as profile, replayRange as range } from "./pendulum-replay-project";

const input = resolve("out/retained-shot-segments");
const engines = ["remotion", "three"] as const;
const names = ["remotion.pendulum-replay", "three-js-pendulum-replay"];
type Entry = {
  engine: string; id: string; descriptorFile: string; mediaFile: string; descriptor: RetainedShotSegment;
  decodedRgbHash: string; receipt: RenderJobRecord;
};

export const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function previewRgbHash(bytes: Buffer): string {
  const png = PNG.sync.read(bytes);
  assert.deepEqual([png.width, png.height], [profile.width, profile.height]);
  const rgb = Buffer.alloc(png.width * png.height * 3);
  for (let i = 0, j = 0; i < png.data.length; i += 4, j += 3) {
    assert.equal(png.data[i + 3], 255);
    rgb[j] = png.data[i]; rgb[j + 1] = png.data[i + 1]; rgb[j + 2] = png.data[i + 2];
  }
  return sha(rgb);
}

/** Open independently backed instances over the same scratch directories. */
export function openRetainedCutStores(work: string) {
  const artifacts = new FileSystemArtifactStore(join(work, "artifacts"));
  const refs = new FileSystemArtifactReferenceStore(join(work, "references"));
  const lifecycle = new LocalArtifactLifecycleManager(artifacts, refs);
  return { artifacts, refs, lifecycle, segments: new RetainedShotSegmentStore(artifacts, lifecycle) };
}

/** Rehydrate A's exact identities from same-checkout receipts and bytes, without invoking a renderer. */
export async function rehydrateRetainedCutInputs(work: string, checkout: string) {
  const snapshotFile = join(input, "source-snapshot.json"), snapshotBytes = await readFile(snapshotFile);
  const snapshot = JSON.parse(snapshotBytes.toString("utf8")) as ProjectSnapshot;
  const a = JSON.parse(await readFile(join(input, "evidence.json"), "utf8")) as {
    checkout: string; status: string; profile: typeof profile; range: typeof range; segments: Entry[];
  };
  assert.deepEqual([a.checkout, a.status, a.profile, a.range, a.segments.map(row => row.engine)],
    [checkout, "passed", profile, range, engines]);
  const { artifacts, segments: writer } = openRetainedCutStores(work);
  const openSegments = () => openRetainedCutStores(work).segments;
  const inputs: {
    id: string; mediaHash: string; engine: (typeof engines)[number]; renderer: RetainedShotSegment["renderer"];
  }[] = [];
  for (const [index, engine] of engines.entries()) {
    const delivery = a.segments[index], descriptorFile = engine + "-segment.json", mediaFile = engine + ".mp4";
    assert.deepEqual([delivery.descriptorFile, delivery.mediaFile], [descriptorFile, mediaFile]);
    const [descriptor, video] = await Promise.all([readFile(join(input, descriptorFile)), readFile(join(input, mediaFile))]);
    assert.deepEqual(JSON.parse(descriptor.toString("utf8")), delivery.descriptor);
    assert.equal(delivery.descriptor.source.snapshot.artifactId, "sha256:" + sha(snapshotBytes));
    assert.equal("sha256:" + sha(descriptor), delivery.id);
    assert.deepEqual([delivery.descriptor.renderer.id, sha(video)], [names[index], delivery.descriptor.media.contentHash]);
    await artifacts.put({ bytes: video, kind: "video", mediaType: "video/mp4" });
    const retained = await writer.retain(snapshot, delivery.receipt);
    assert.deepEqual([retained.record.id, retained.segment, retained.decodedRgbHash],
      [delivery.id, delivery.descriptor, delivery.decodedRgbHash]);
    inputs.push({ id: delivery.id, mediaHash: sha(video), engine, renderer: retained.segment.renderer });
  }
  assert.notEqual(inputs[0].id, inputs[1].id);

  async function assertOriginalsUnchanged() {
    const reader = openSegments();
    assert.deepEqual(await readFile(snapshotFile), snapshotBytes);
    for (const origin of inputs) {
      const retained = await reader.read(origin.id);
      assert.deepEqual([retained.record.id, "sha256:" + sha(retained.descriptorBytes), sha(retained.videoBytes)],
        [origin.id, origin.id, origin.mediaHash]);
      const [descriptor, video] = await Promise.all([
        readFile(join(input, origin.engine + "-segment.json")), readFile(join(input, origin.engine + ".mp4")),
      ]);
      assert.deepEqual(["sha256:" + sha(descriptor), sha(video)], [origin.id, origin.mediaHash]);
    }
  }

  return { inputs, reader: openSegments(), assertOriginalsUnchanged };
}
