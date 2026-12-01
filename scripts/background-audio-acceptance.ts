import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CreativeAssetImport, CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { TimelineInspectionInterval, TimelineInspectionReport } from "../src/contracts/inspection";
import type { Clip, ProjectAsset, ProjectDocument } from "../src/contracts/project";
import type { TimelinePatchOperation } from "../src/contracts/project-patch";
import { FileSystemArtifactReferenceStore } from "../src/platform/artifact-lifecycle";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { openCreativeHost } from "../src/platform/creative-host";
import { hashProject, type ProjectSnapshot } from "../src/platform/project-snapshots";

const output = resolve("out/background-audio");
await mkdir(output, { recursive: true });
const files = ["evidence.json", "baseline.json", "with-background.json", "edited.json", "restored.json", "narration.wav", "background.wav"];
await Promise.all(files.map(name => rm(join(output, name), { force: true })));
const root = await mkdtemp(join(tmpdir(), "sciencemotion-background-audio-"));
const directory = join(root, "workspace");
const store = new FileSystemArtifactStore(join(directory, "artifacts"));
const refs = new FileSystemArtifactReferenceStore(join(directory, "references"));
const fps = 24, sampleRate = 48000, durationFrames = 72, width = 320, height = 180;
const projectId = "background-audio-fixture", runId = "p2-6-a-background-audio";
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", fps, durationFrames };
let host: CreativeHost | undefined, calls = 0;

const actor = () => host!.createSession({ projectId, allowDestructive: true,
  permissions: ["project.read", "project.write", "snapshot.read", "snapshot.write", "snapshot.restore", "artifact.write"],
  toolIds: ["project.create", "project.inspect", "project.scene.create", "project.snapshot.save", "project.snapshot.inspect",
    "project.snapshot.restore", "assets.import", "timeline.edit", "inspect.timeline", "render.video"] });
const call = (session: CreativeSession, toolId: string, input: unknown) =>
  session.invoke({ runId, callId: String(++calls), toolVersion: "1.0.0", toolId, input });
async function invoke<T>(session: CreativeSession, toolId: string, input: unknown) {
  const result = await call(session, toolId, input);
  assert.ok(result.ok, `${toolId}: ${JSON.stringify(result.diagnostics)}`);
  return result.output as T;
}
async function rejects(session: CreativeSession, toolId: string, input: unknown, pattern: RegExp) {
  const result = await call(session, toolId, input);
  assert.equal(result.ok, false, `${toolId} unexpectedly succeeded`);
  assert.match(JSON.stringify(result.diagnostics), pattern);
  assert.ok(!result.artifacts?.length, "A rejected invocation must not publish media");
  return result.diagnostics;
}
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const artifactId = (bytes: Uint8Array) => "sha256:" + sha(bytes);
const save = (name: string, data: unknown) => writeFile(join(output, name), JSON.stringify(data, null, 2) + "\n");
const getProject = (session: CreativeSession) => invoke<ProjectDocument>(session, "project.inspect", {});
const edit = (session: CreativeSession, baseRevisionId: string, edits: TimelinePatchOperation[]) =>
  invoke<{ revisionId: string; changedClipIds: string[]; changedCaptionIds?: string[] }>(session, "timeline.edit", { baseRevisionId, edits });
const readSnapshot = (session: CreativeSession, snapshotId: string) => invoke<ProjectSnapshot>(session, "project.snapshot.inspect", { snapshotId });

function wav(duration: number, channels: 1 | 2, frequency: number) {
  const samples = sampleRate * duration / fps, align = channels * 2, bytes = Buffer.alloc(44 + samples * align);
  assert.ok(Number.isSafeInteger(samples));
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * align, 28);
  bytes.writeUInt16LE(align, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < samples; i++) for (let c = 0; c < channels; c++) {
    const sample = Math.round(8800 * Math.sin(2 * Math.PI * (frequency + c * 71) * i / sampleRate));
    bytes.writeInt16LE(sample, 44 + i * align + c * 2);
  }
  return { bytes, samples, channels, frequency };
}

const narration = wav(36, 1, 251), background = wav(60, 2, 440);
const voice: Clip = { id: "voice-clip", assetId: "voice-pcm", startFrame: 16, durationFrames: 26, inFrame: 2, gain: 1 };
const bed: Clip = { id: "ambience-clip", assetId: "bed-pcm", startFrame: 8, durationFrames: 44, inFrame: 2, gain: 0.25 };
const moved: Clip = { ...bed, startFrame: 11, durationFrames: 36, inFrame: 8 };
const baseCaption = { id: "before-voice", text: "Background alone is not narration", startFrame: 12, durationFrames: 2 };
const voiceCaption = { id: "during-voice", text: "Narration caption", startFrame: 20, durationFrames: 5 };
const place = (clip: Clip, trackId: string, audioRole?: "background" | "narration"): TimelinePatchOperation =>
  ({ op: "place-clip", trackId, clip, ...(audioRole === undefined ? {} : { audioRole }) });
const interval = (kind: "background" | "narration", clip: Clip, bytes: Uint8Array): TimelineInspectionInterval => ({
  kind, clipId: clip.id, assetId: clip.assetId, artifactId: artifactId(bytes), startFrame: clip.startFrame,
  endFrame: clip.startFrame + clip.durationFrames, gain: clip.gain ?? 1, sourceStartFrame: clip.inFrame ?? 0,
});
function unchangedEditorial(project: ProjectDocument, baseline: ProjectDocument) {
  assert.deepEqual(project.sequences[0].captions, baseline.sequences[0].captions);
  assert.deepEqual(project.shots, baseline.shots);
  assert.deepEqual(project.tracks?.find(track => track.id === "voice-track"), baseline.tracks?.find(track => track.id === "voice-track"));
  assert.deepEqual(project.clips?.find(clip => clip.id === voice.id), voice);
}
const editorial = (p: ProjectDocument) => ({ trackIds: p.sequences[0].trackIds, captions: p.sequences[0].captions, tracks: p.tracks, clips: p.clips, assets: p.assets });

async function snapshot(session: CreativeSession, id: string, revisionId: string) {
  const receipt = await invoke<SnapshotReceipt>(session, "project.snapshot.save", { snapshotId: id, revisionId });
  const saved = await readSnapshot(session, id);
  assert.equal(saved.id, id);
  assert.equal(receipt.contentHash, saved.contentHash);
  assert.equal(saved.contentHash, hashProject(saved.document));
  assert.equal(saved.document.revisions.at(-1)?.id, revisionId);
  return saved;
}
async function timeline(session: CreativeSession, saved: ProjectSnapshot, clip?: Clip) {
  const report = await invoke<TimelineInspectionReport>(session, "inspect.timeline",
    { snapshotId: saved.id, requireNarrationForCaptions: true });
  assert.deepEqual([report.snapshotId, report.snapshotHash, report.revisionId, report.fps], [saved.id, saved.contentHash, saved.document.revisions.at(-1)?.id, fps]);
  assert.deepEqual(report.intervals.filter(row => row.kind === "narration"), [interval("narration", voice, narration.bytes)]);
  assert.deepEqual(report.intervals.filter(row => row.kind === "background"), clip ? [interval("background", clip, background.bytes)] : []);
  assert.deepEqual(report.issues.map(issue => [issue.code, issue.captionId, issue.uncovered]),
    [["TIMELINE_CAPTION_NARRATION_GAP", baseCaption.id, [{ startFrame: 12, endFrame: 14 }]]]);
  return report;
}
async function readAsset(id: string, expected: Uint8Array) {
  const bytes = await store.read(id);
  assert.ok(bytes);
  assert.equal(id, artifactId(bytes));
  assert.deepEqual(Buffer.from(bytes), Buffer.from(expected));
  return { id, bytes: bytes.byteLength, sha256: sha(bytes) };
}

try {
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const approved: CreativeAssetImport[] = [
    { projectId, sourceId: "narration-source", path: join(root, "voice-source.wav"), mediaType: "audio/wav", attribution: "Synthetic narration timing reference" },
    { projectId, sourceId: "background-source", path: join(root, "bed-source.wav"), mediaType: "audio/wav", attribution: "Synthetic stereo background timing reference" },
  ];
  await Promise.all([writeFile(approved[0].path, narration.bytes), writeFile(approved[1].path, background.bytes)]);
  host = await openCreativeHost({ directory, assetImports: approved });
  const editor = actor();
  await invoke(editor, "project.create", { name: "Independent background and narration", episodeId: runId, width, height, fps, durationFrames });
  await invoke(editor, "project.scene.create", { sceneId: "scene", name: "Visual timeline", durationFrames });
  const importWav = (sourceId: string, assetId: string) =>
    invoke<{ artifactId: string; asset: ProjectAsset; revisionId: string }>(editor, "assets.import", { sourceId, assetId, mediaType: "audio/wav" });
  const speech = await importWav(approved[0].sourceId, voice.assetId);
  assert.equal(speech.artifactId, artifactId(narration.bytes));
  const captionEdit = (cue: typeof baseCaption): TimelinePatchOperation => {
    const { id, ...caption } = cue;
    return { op: "set-caption", captionId: id, caption };
  };
  const voiceEdit = await edit(editor, speech.revisionId, [place(voice, "voice-track"), captionEdit(baseCaption), captionEdit(voiceCaption)]);
  const baseline = await snapshot(editor, "narration-baseline", voiceEdit.revisionId);
  assert.deepEqual(baseline.document.tracks, [{ id: "voice-track", name: "voice-track", kind: "audio", clipIds: [voice.id] }]);
  const beforeTimeline = await timeline(editor, baseline);
  const denied = await rejects(editor, "assets.import", { sourceId: "not-approved", assetId: "unapproved-pcm", mediaType: "audio/wav" }, /HOST_ASSET_IMPORT_DENIED/);
  assert.deepEqual(await getProject(editor), baseline.document);
  const imported = await importWav(approved[1].sourceId, bed.assetId);
  assert.equal(imported.artifactId, artifactId(background.bytes));
  assert.notEqual(imported.artifactId, speech.artifactId);
  assert.deepEqual(imported.asset.metadata, { mediaType: "audio/wav", sourceId: approved[1].sourceId,
    sampleRate, channels: background.channels, sampleCount: background.samples });
  assert.equal(imported.asset.attribution, approved[1].attribution);
  const placed = await edit(editor, imported.revisionId, [place(bed, "ambience-track", "background")]);
  assert.deepEqual(placed.changedClipIds, [bed.id]);
  const initial = await snapshot(editor, "with-background", placed.revisionId);
  assert.deepEqual(initial.document.tracks?.find(track => track.id === "ambience-track"),
    { id: "ambience-track", name: "ambience-track", kind: "audio", audioRole: "background", clipIds: [bed.id] });
  unchangedEditorial(initial.document, baseline.document);
  const placedTimeline = await timeline(editor, initial, bed);
  assert.deepEqual(placedTimeline.intervals.filter(row => row.kind !== "background"), beforeTimeline.intervals);

  // A re-placement without a role keeps the current track role. Pair it with an
  // invalid change so the test also proves no partial mutation can be committed.
  const invalidBatches: Array<{ name: string; edits: TimelinePatchOperation[]; pattern: RegExp }> = [
    { name: "source-overrun", edits: [place(moved, "ambience-track"),
      place({ ...moved, id: "invalid-source", startFrame: 53, durationFrames: 4, inFrame: 58 }, "ambience-track")], pattern: /exceeds the WAV source duration/ },
    { name: "background-overlap", edits: [place(moved, "ambience-track"),
      place({ ...moved, id: "invalid-overlap", startFrame: 26, durationFrames: 6 }, "ambience-track")], pattern: /background.*overlaps/i },
    { name: "role-conflict", edits: [place(moved, "ambience-track"), place(moved, "voice-track", "background")], pattern: /role/i },
  ];
  for (const item of invalidBatches) {
    await rejects(editor, "timeline.edit", { baseRevisionId: placed.revisionId, edits: item.edits }, item.pattern);
    assert.deepEqual(await getProject(editor), initial.document);
  }
  const move = await edit(editor, placed.revisionId, [place(moved, "ambience-track")]);
  assert.deepEqual(move.changedClipIds, [bed.id]);
  assert.ok(!move.changedCaptionIds?.length);
  const edited = await snapshot(editor, "edited-background", move.revisionId);
  assert.notEqual(edited.contentHash, initial.contentHash);
  unchangedEditorial(edited.document, baseline.document);
  assert.deepEqual(edited.document.tracks, initial.document.tracks);
  const finalTimeline = await timeline(editor, edited, moved);
  assert.deepEqual(finalTimeline.intervals.filter(row => row.kind !== "background"), beforeTimeline.intervals);
  const clipped = await invoke<TimelineInspectionReport>(editor, "inspect.timeline",
    { snapshotId: edited.id, range: { startFrame: 14, durationFrames: 6 } });
  assert.deepEqual(clipped.intervals.filter(row => row.kind === "background"),
    [{ ...interval("background", moved, background.bytes), startFrame: 14, endFrame: 20, sourceStartFrame: 11 }]);

  const beforeDelivery = await store.list();
  const rejectedExport = await rejects(editor, "render.video",
    { snapshotId: edited.id, startFrame: 14, durationFrames: 10 }, /BACKGROUND_AUDIO_MIX_UNAVAILABLE/);
  const { record: admitted } = await editor.jobs.submit({
    toolId: "render.video", input: { snapshotId: edited.id, startFrame: 14, durationFrames: 10 },
    toolVersion: "1.0.0", runId, callId: "background-export-job", submissionId: "background-export-job",
  });
  const deadline = Date.now() + 15_000;
  let job = admitted;
  while (["queued", "running", "stopping", "publishing"].includes(job.state)) {
    assert.ok(Date.now() < deadline, "The rejected background render job did not settle");
    await new Promise(resolve => setTimeout(resolve, 20));
    const current = await editor.jobs.get(admitted.id);
    assert.ok(current);
    job = current;
  }
  assert.deepEqual([job.state, job.diagnostic?.code, job.input.snapshot.contentHash, job.result, job.publicationStartedAt, job.outcomeUnknown],
    ["failed", "BACKGROUND_AUDIO_MIX_UNAVAILABLE", edited.contentHash, undefined, undefined, false]);
  assert.deepEqual(await store.list(), beforeDelivery);
  const bgRef = (await refs.list({ artifactId: imported.artifactId, ownerType: "snapshot" })).map(row => JSON.parse(row.ownerId)[2]);
  assert.deepEqual(bgRef.sort(), [edited.id, initial.id].sort());
  const orphan = await store.put({ bytes: Buffer.from("Unowned P2.6-A garbage collection witness"), kind: "data", mediaType: "text/plain" });
  await host.close();
  await Promise.all(approved.map(item => rm(item.path)));
  for (const item of approved) await assert.rejects(() => readFile(item.path), { code: "ENOENT" });
  host = await openCreativeHost({ directory });
  const reopened = actor();
  assert.deepEqual(await getProject(reopened), edited.document);
  for (const item of [baseline, initial, edited]) assert.deepEqual(await readSnapshot(reopened, item.id), item);
  const collected = await host.maintenance.collectGarbage(0);
  assert.deepEqual(collected.errors, []);
  assert.ok(collected.deleted.includes(orphan.id));
  for (const id of [speech.artifactId, imported.artifactId]) assert.ok(!collected.deleted.includes(id));
  const restoredProject = await invoke<ProjectDocument>(reopened, "project.snapshot.restore",
    { snapshotId: initial.id, baseRevisionId: move.revisionId, message: "Restore initial background placement" });
  assert.deepEqual(editorial(restoredProject), editorial(initial.document));
  const restoredRevision = restoredProject.revisions.at(-1)!;
  assert.deepEqual([restoredRevision.parentRevisionId, restoredRevision.snapshotHash], [move.revisionId, initial.contentHash]);
  const restored = await snapshot(reopened, "restored-background", restoredRevision.id);
  const restoredTimeline = await timeline(reopened, restored, bed);
  assert.deepEqual(restoredTimeline.intervals, placedTimeline.intervals);
  assert.deepEqual(await readSnapshot(reopened, edited.id), edited);
  const retainedNarration = await readAsset(speech.artifactId, narration.bytes), retainedBackground = await readAsset(imported.artifactId, background.bytes);

  await Promise.all([
    save("baseline.json", baseline), save("with-background.json", initial), save("edited.json", edited), save("restored.json", restored),
    writeFile(join(output, "narration.wav"), narration.bytes), writeFile(join(output, "background.wav"), background.bytes),
  ]);
  Object.assign(evidence, { status: "passed", sourceFilesRemovedBeforeReopen: true, clearedUnownedArtifact: orphan.id,
    beforeTimeline, placedTimeline, finalTimeline, restoredTimeline, clipped, deniedImport: denied,
    rejectedAtomically: invalidBatches.map(item => item.name), mixedExportRejected: { foreground: rejectedExport, job },
    snapshots: Object.fromEntries([baseline, initial, edited, restored].map(s => [s.id, s.contentHash])),
    inputs: { narration: retainedNarration, background: retainedBackground }, preservedSnapshotAssetRefs: bgRef, collected });
  console.log("Verified independent PCM background and narration placements, bounded edits, caption isolation, and byte-exact snapshot recovery.");
  console.log("Background-overlapping foreground and job delivery were rejected without an artifact. Mixing and ducking stay deferred to P2.6-B.");
} catch (error) {
  Object.assign(evidence, { status: "failed", failure: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  try { await host?.close(); }
  finally {
    await save("evidence.json", evidence);
    await rm(root, { recursive: true, force: true });
  }
}
