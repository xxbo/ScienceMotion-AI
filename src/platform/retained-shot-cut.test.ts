import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryArtifactReferenceStore, LocalArtifactLifecycleManager } from "./artifact-lifecycle";
import { InMemoryArtifactStore } from "./artifact-store";
import { RetainedShotCutStore } from "./retained-shot-cut";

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
