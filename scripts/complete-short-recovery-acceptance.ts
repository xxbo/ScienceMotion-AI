import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CreativeDeliveryReport, DeliverySnapshot } from "../src/contracts/creative-delivery";
import type { CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { CreativeJobSubmission } from "../src/contracts/creative-jobs";
import type { TimelineInspectionReport } from "../src/contracts/inspection";
import type { ProjectDocument } from "../src/contracts/project";
import type { ProjectGraphPreviewRequest } from "../src/contracts/renderer";
import { abortable } from "../src/platform/abortable";
import { FileSystemArtifactReferenceStore } from "../src/platform/artifact-lifecycle";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { verifyCreativeDelivery, verifyCreativeDeliveryRecovery } from "../src/platform/creative-delivery";
import { openCreativeHost } from "../src/platform/creative-host";
import { hashProject, type ProjectSnapshot } from "../src/platform/project-snapshots";
import { jobOutputOwner, readVerifiedJobArtifact } from "../src/platform/render-job-output";
import { activeJobStates, validateJobRecord } from "../src/platform/render-job-validation";
import { readPcmWav } from "../src/platform/wav-input";
import { RemotionProjectGraphRenderer } from "../src/renderers/remotion/remotion-project-graph-renderer";
import { verifyShortAudio } from "./fixtures/p26d-audio-evidence";
import {
  buildCompleteShort, createShortSources, reviseCompleteShort, shortAudio, shortCaptions, shortClips, shortProfile,
  shortProjectId, shortRevision, shortToolIds,
} from "./fixtures/p26d-complete-short";
import { withMissingBackground } from "./fixtures/p26e-background-fault";

const output = resolve("out/complete-short-recovery");
const outputFiles = ["evidence.json", "approved.mp4", "recovered.mp4", "approved-snapshot.json", "recovered-snapshot.json",
  "draft-snapshot.json", "narration.wav", "background.wav"];
await mkdir(output, { recursive: true });
await Promise.all(outputFiles.map(file => rm(join(output, file), { force: true })));
const root = await mkdtemp(join(tmpdir(), "sciencemotion-complete-short-recovery-"));
const directory = join(root, "workspace");
const artifacts = new FileSystemArtifactStore(join(directory, "artifacts"));
const references = new FileSystemArtifactReferenceStore(join(directory, "references"));
const { width, height, fps, durationFrames } = shortProfile, profile = { width, height, fps };
const range = { startFrame: 0, durationFrames }, durationSeconds = durationFrames / fps;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const evidence: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running", projectId: shortProjectId, profile, range, durationSeconds };
const runId = "p2-6-e-complete-short";
let host: CreativeHost | undefined, callCount = 0;

const save = (file: string, json: unknown) => writeFile(join(output, file), JSON.stringify(json, null, 2) + "\n");
const approval = (snapshot: ProjectSnapshot): DeliverySnapshot =>
  ({ id: snapshot.id, revisionId: snapshot.document.revisions.at(-1)!.id, contentHash: snapshot.contentHash });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Hold one actual preview before rendering to put the full video deterministically behind the scheduler's single slot. */
class PreviewBarrier extends RemotionProjectGraphRenderer {
  private gate?: { frame: number; entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> };

  hold(frame: number) {
    assert.equal(this.gate, undefined);
    const gate = { frame, entered: deferred(), release: deferred() };
    this.gate = gate;
    return { entered: gate.entered.promise, release: () => gate.release.resolve() };
  }

  override async renderPreview(request: ProjectGraphPreviewRequest) {
    const gate = this.gate;
    if (gate && request.frame === gate.frame) {
      this.gate = undefined;
      gate.entered.resolve();
      if (request.signal) await abortable(request.signal, () => gate.release.promise);
      else await gate.release.promise;
    }
    return super.renderPreview(request);
  }
}

function editor(host: CreativeHost) {
  return host.createSession({ projectId: shortProjectId, allowDestructive: true,
    permissions: ["project.read", "project.write", "snapshot.read", "snapshot.write", "snapshot.restore", "artifact.read", "artifact.write"],
    toolIds: [...shortToolIds, "project.snapshot.save", "project.snapshot.inspect", "project.snapshot.restore", "inspect.timeline", "render.preview", "render.video"] });
}

async function invoke<T>(session: CreativeSession, toolId: string, input: unknown): Promise<T> {
  const manifest = await session.manifest(toolId);
  assert.ok(manifest, "Expected enabled tool " + toolId);
  const result = await session.invoke({ toolId, toolVersion: manifest.version, input, runId, callId: String(++callCount) });
  assert.ok(result.ok, toolId + " " + JSON.stringify(result.diagnostics));
  return result.output as T;
}

async function inspect(session: CreativeSession, id: string) {
  const result = await invoke<ProjectSnapshot>(session, "project.snapshot.inspect", { snapshotId: id });
  assert.equal(result.projectId, shortProjectId);
  assert.equal(result.contentHash, hashProject(result.document));
  return result;
}

async function snapshot(session: CreativeSession, id: string, revisionId: string) {
  const saved = await invoke<SnapshotReceipt>(session, "project.snapshot.save", { snapshotId: id, revisionId });
  const retained = await inspect(session, id);
  assert.deepEqual(approval(retained), { id, revisionId, contentHash: saved.contentHash });
  return retained;
}

async function restore(session: CreativeSession, saved: ProjectSnapshot, baseRevisionId: string, message: string) {
  const doc = await invoke<ProjectDocument>(session, "project.snapshot.restore", { snapshotId: saved.id, baseRevisionId, message });
  const revision = doc.revisions.at(-1)!;
  assert.notEqual(revision.id, baseRevisionId);
  assert.equal(revision.parentRevisionId, baseRevisionId);
  assert.equal(revision.snapshotHash, saved.contentHash);
  return revision;
}

function authoredHash(document: ProjectDocument) {
  return hashProject({ ...document, project: { ...document.project, updatedAt: document.project.createdAt }, revisions: [] });
}

function hitLabel(document: ProjectDocument) {
  return document.nodes.find(node => node.id === shortRevision.nodeId)?.components.find(part => part.kind === "text")?.data.text;
}

async function timeline(session: CreativeSession, saved: ProjectSnapshot) {
  const result = await invoke<TimelineInspectionReport>(session, "inspect.timeline", { snapshotId: saved.id, requireNarrationForCaptions: true });
  const { snapshotId, snapshotHash, revisionId, ...layout } = result;
  assert.deepEqual({ id: snapshotId, contentHash: snapshotHash, revisionId }, approval(saved));
  assert.deepEqual([layout.fps, layout.sequenceFrames, layout.range], [fps, durationFrames, { startFrame: 0, endFrame: durationFrames }]);
  assert.equal(layout.outcome, "no-issues-detected");
  assert.deepEqual(layout.issues, []);
  assert.equal(layout.coverage.requireNarrationForCaptions, true);
  return layout;
}

async function waitForTerminal(session: CreativeSession, id: string) {
  const timeout = AbortSignal.timeout(45_000);
  for (;;) {
    timeout.throwIfAborted();
    const record = await abortable(timeout, () => session.jobs.get(id));
    assert.ok(record, "A durably admitted render job disappeared");
    if (!activeJobStates.has(record.state)) {
      validateJobRecord(record);
      return record;
    }
    await delay(35, undefined, { signal: timeout });
  }
}

async function verifiedReceipt(session: CreativeSession, report: CreativeDeliveryReport) {
  const { job } = report.video;
  assert.equal(job.state, "succeeded");
  assert.ok(job.result);
  assert.deepEqual(await session.jobs.get(job.id), job);
  const bytes = await readVerifiedJobArtifact(artifacts, job.result);
  assert.ok(bytes);
  return { receipt: job.result, bytes };
}

async function persistDelivery(file: string, snapshotFile: string, session: CreativeSession, report: CreativeDeliveryReport, saved: ProjectSnapshot) {
  assert.deepEqual([report.snapshot, report.range, report.profile], [approval(saved), range, profile]);
  assert.deepEqual(report.video.job.input.snapshot, report.snapshot);
  assert.deepEqual(report.video.job.input.render, { operation: "video", ...range });
  assert.deepEqual([report.video.decoded.codec, report.video.decoded.frames, report.video.decoded.durationSeconds], ["h264", durationFrames, durationSeconds]);
  const audio = report.video.decoded.audio;
  assert.ok(audio);
  assert.deepEqual([audio.codec, audio.sampleRate, audio.channels], ["aac", 48_000, 2]);
  const { receipt, bytes } = await verifiedReceipt(session, report);
  await Promise.all([writeFile(join(output, file), bytes), save(snapshotFile, saved)]);
  return { file, snapshotFile, snapshot: approval(saved), receipt, report };
}

async function videoInventory() {
  return (await artifacts.list({ kind: "video" })).map(({ id, contentHash, sizeBytes }) => ({ id, contentHash, sizeBytes }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function decodeAudio(file: string, audio: NonNullable<CreativeDeliveryReport["video"]["decoded"]["audio"]>) {
  const bytes = audio.samples * audio.channels * 2;
  const pcm = execFileSync("ffmpeg", ["-v", "error", "-xerror", "-nostdin", "-threads", "1", "-protocol_whitelist", "file,pipe",
    "-i", join(output, file), "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"], { timeout: 20_000, maxBuffer: bytes + 8192 });
  assert.equal(pcm.length, bytes);
  assert.equal(sha256(pcm), audio.pcmHash);
  return pcm;
}

try {
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const sources = await createShortSources(root);
  const renderer = new PreviewBarrier();
  host = await openCreativeHost({ directory, assetImports: sources, renderer, renderJobs: { maxConcurrentJobs: 1 } });
  const original = editor(host);
  const edit = <T,>(toolId: string, input: unknown) => invoke<T>(original, toolId, input);
  const base = await buildCompleteShort(edit);
  const baseline = await snapshot(original, "short-recovery-baseline", base.revisionId);
  const amended = await reviseCompleteShort(edit, base.revisionId);
  const approved = await snapshot(original, "short-recovery-approved", amended.revisionId);
  assert.equal(hitLabel(approved.document), shortRevision.revisedText);
  const approvedTimeline = await timeline(original, approved);
  const reference = await verifyCreativeDelivery(original, artifacts, { approved: approval(approved), range, maxPreviewFrames: 6, timeoutMs: 105_000 });
  assert.equal(reference.renderContentHash, authoredHash(approved.document));
  evidence.approved = await persistDelivery("approved.mp4", "approved-snapshot.json", original, reference, approved);

  const retainedAudio = new Map<string, Buffer>();
  const inputs: { role: keyof typeof shortAudio; assetId: string; file: string; artifactId: string; sha256: string;
    byteLength: number; info: ReturnType<typeof readPcmWav>; attribution: string }[] = [];
  for (const role of ["narration", "background"] as const) {
    const source = shortAudio[role], asset = approved.document.assets.find(item => item.id === source.assetId);
    assert.ok(asset?.contentHash);
    const artifactId = "sha256:" + asset.contentHash, wav = await artifacts.read(artifactId);
    const importedFrom = sources.find(item => item.sourceId === source.sourceId);
    assert.ok(wav && importedFrom);
    assert.equal(sha256(wav), asset.contentHash);
    const bytes = Buffer.from(wav);
    assert.deepEqual(bytes, await readFile(importedFrom.path));
    const info = readPcmWav(bytes);
    assert.deepEqual([info.channels, info.sampleRate], [role === "narration" ? 1 : 2, source.sampleRate]);
    await writeFile(join(output, source.filename), bytes);
    retainedAudio.set(artifactId, bytes);
    inputs.push({ role, assetId: source.assetId, file: source.filename, artifactId, sha256: asset.contentHash, byteLength: bytes.length, info,
      attribution: source.attribution });
  }
  evidence.inputs = inputs;
  const score = inputs.find(item => item.role === "background")!;

  // Put the working draft back on the earlier label, without changing either admitted immutable approval.
  const rolledBack = await restore(original, baseline, amended.revisionId, "Prepare a divergent draft before delivery recovery");
  const draft = await snapshot(original, "short-recovery-divergent-draft", rolledBack.id);
  assert.equal(hitLabel(draft.document), shortRevision.previousText);
  assert.equal(authoredHash(draft.document), authoredHash(baseline.document));
  assert.notEqual(authoredHash(draft.document), reference.renderContentHash);
  await save("draft-snapshot.json", draft);
  evidence.divergentDraft = { file: "draft-snapshot.json", snapshot: approval(draft), baseline: approval(baseline), label: hitLabel(draft.document) };

  const ledgersBefore = await videoInventory();
  const prior = await verifiedReceipt(original, reference);
  assert.deepEqual(ledgersBefore, [{ id: prior.receipt.artifactId, contentHash: prior.receipt.contentHash, sizeBytes: prior.receipt.sizeBytes }]);
  const carryRefs = async () => (await references.list({ artifactId: prior.receipt.artifactId })).sort((a, b) => a.id.localeCompare(b.id));
  const priorRefs = await carryRefs();
  assert.ok(priorRefs.some(ref => ref.ownerId === jobOutputOwner(reference.video.job).ownerId && ref.ownerType === "render-job" && ref.role === "host-output"));
  const previewVersion = (await original.manifest("render.preview"))!.version;
  const videoVersion = (await original.manifest("render.video"))!.version;
  const submission: CreativeJobSubmission = { submissionId: "missing-background-video", callId: "missing-background", runId,
    toolId: "render.video", toolVersion: videoVersion, input: { snapshotId: approved.id, ...range } };
  const frame = reference.previews[0].frame;
  const gate = renderer.hold(frame);
  const failed = await (async () => {
    try {
      const blocking = await original.jobs.submit({ submissionId: "preview-scheduler-barrier", callId: "barrier-preview", runId, toolId: "render.preview",
        toolVersion: previewVersion, input: { snapshotId: approved.id, frame } });
      assert.equal(blocking.created, true);
      await abortable(AbortSignal.timeout(10_000), () => gate.entered);
      assert.equal((await original.jobs.get(blocking.record.id))?.state, "running");
      const queued = await original.jobs.submit(submission);
      assert.equal(queued.created, true);
      assert.equal(queued.record.state, "queued");
      assert.deepEqual(queued.record.input.snapshot, approval(approved));
      assert.equal((await original.jobs.get(queued.record.id))?.state, "queued");

      // Candidate admission verifies all source bytes; move only the score after admission, while render is still queued.
      return await withMissingBackground({ directory, quarantineDirectory: root, artifactId: score.artifactId }, async ({ record, sha256: hash, byteLength }) => {
        assert.deepEqual([record.id, hash, byteLength], [score.artifactId, score.sha256, score.byteLength]);
        assert.equal(await artifacts.read(score.artifactId), undefined);
        assert.deepEqual(await artifacts.get(score.artifactId), record);
        const during = await verifiedReceipt(original, reference);
        assert.deepEqual(during, prior);
        gate.release();
        const [preview, failed] = await Promise.all([waitForTerminal(original, blocking.record.id), waitForTerminal(original, queued.record.id)]);
        assert.equal(preview.state, "succeeded", "The held preview must run through the real renderer");
        assert.equal(preview.result?.artifactId, reference.previews[0].job.result?.artifactId);
        assert.equal(failed.inputHash, queued.record.inputHash);
        assert.deepEqual(failed.input, queued.record.input);
        assert.equal(failed.state, "failed");
        assert.equal(failed.diagnostic?.code, "HOST_WAV_INVALID");
        assert.equal(failed.outcomeUnknown, false);
        assert.equal(failed.result, undefined);
        assert.equal(failed.publicationStartedAt, undefined);
        const jobOutputReferences = await references.list(jobOutputOwner(failed));
        assert.deepEqual(jobOutputReferences, []);
        const videoInventoryAfter = await videoInventory();
        assert.deepEqual(videoInventoryAfter, ledgersBefore);
        assert.deepEqual(await carryRefs(), priorRefs);
        assert.deepEqual(await verifiedReceipt(original, reference), prior);
        return { fault: "retained-background-blob-unavailable-after-admission", artifactId: score.artifactId, sha256: hash, byteLength,
          submission, queued: queued.record, blockingPreview: { id: preview.id, frame, artifactId: preview.result!.artifactId }, record: failed,
          jobOutputReferences, videoInventoryBefore: ledgersBefore, videoInventoryAfter, approvedReceiptReadableWhileMissing: true };
      });
    } finally { gate.release(); }
  })();
  evidence.failed = failed;

  // Restore verified storage before reopening. Drop the import files and all source approvals from the new Host.
  assert.deepEqual(Buffer.from((await artifacts.read(score.artifactId))!), retainedAudio.get(score.artifactId));
  await host.close();
  host = undefined;
  await Promise.all(sources.map(source => rm(source.path)));
  for (const source of sources) await assert.rejects(readFile(source.path), { code: "ENOENT" });
  host = await openCreativeHost({ directory });
  const reopened = editor(host);
  assert.deepEqual(await inspect(reopened, approved.id), approved);
  assert.deepEqual(await inspect(reopened, draft.id), draft);
  assert.deepEqual(await invoke<ProjectDocument>(reopened, "project.inspect", {}), draft.document);
  assert.deepEqual(await reopened.jobs.get(failed.record.id), failed.record);
  const failedStatus = await host.maintenance.renderJobs.inspect(shortProjectId, failed.record.id);
  assert.ok(failedStatus && "record" in failedStatus);
  assert.deepEqual(failedStatus.record, failed.record);
  assert.deepEqual(failedStatus.retention, {});
  assert.equal(failedStatus.output, undefined);
  assert.equal(failedStatus.needsReconciliation, false);
  assert.equal(failedStatus.untrackedPublication, false);
  assert.equal(failedStatus.input.retained, true);
  for (const item of inputs) {
    assert.deepEqual(Buffer.from((await artifacts.read(item.artifactId))!), retainedAudio.get(item.artifactId));
  }
  const jobCountBefore = (await reopened.jobs.list()).total;
  const replay = await reopened.jobs.submit(submission);
  const jobCountAfter = (await reopened.jobs.list()).total;
  assert.deepEqual(replay, { created: false, record: failed.record });
  assert.equal(jobCountAfter, jobCountBefore);
  assert.deepEqual(await verifiedReceipt(reopened, reference), prior);
  evidence.replay = { ...replay, jobCountBefore, jobCountAfter, failureInspection: failedStatus };

  const restored = await restore(reopened, approved, rolledBack.id, "Restore the approved cache short after verified delivery failure");
  const recovered = await snapshot(reopened, "short-recovery-restored", restored.id);
  assert.notEqual(recovered.contentHash, approved.contentHash);
  assert.equal(authoredHash(recovered.document), reference.renderContentHash);
  assert.equal(hitLabel(recovered.document), shortRevision.revisedText);
  assert.deepEqual(recovered.document.sequences[0].captions, [...shortCaptions]);
  assert.deepEqual(recovered.document.sequences[0].captions, approved.document.sequences[0].captions);
  assert.deepEqual(recovered.document.clips, approved.document.clips);
  assert.deepEqual(recovered.document.tracks, approved.document.tracks);
  assert.deepEqual(recovered.document.assets, approved.document.assets);
  const restoredTimeline = await timeline(reopened, recovered);
  assert.deepEqual(restoredTimeline, approvedTimeline);
  evidence.timeline = restoredTimeline;
  const recovery = await verifyCreativeDeliveryRecovery(reopened, artifacts, { reference, restored: approval(recovered), timeoutMs: 105_000 });
  assert.deepEqual(recovery.sourceSnapshot, approval(approved));
  const restoredReport = recovery.restored;
  assert.deepEqual(restoredReport.previews.map(p => ({ frame: p.frame, hash: p.rgbaHash })),
    reference.previews.map(p => ({ frame: p.frame, hash: p.rgbaHash })));
  const newJob = restoredReport.video.job;
  for (const job of [failed.record, reference.video.job]) {
    assert.notEqual(newJob.id, job.id);
    assert.notEqual(newJob.input.submissionId, job.input.submissionId);
    assert.notEqual(newJob.inputHash, job.inputHash);
  }
  assert.deepEqual(restoredReport.video.decoded, reference.video.decoded);
  const restoredDelivery = await persistDelivery("recovered.mp4", "recovered-snapshot.json", reopened, restoredReport, recovered);
  evidence.recovered = restoredDelivery;
  assert.deepEqual(await reopened.jobs.get(failed.record.id), failed.record);
  assert.deepEqual(await references.list(jobOutputOwner(failed.record)), []);
  assert.deepEqual(await verifiedReceipt(reopened, reference), prior);
  const recoveredOutputRefs = await references.list(jobOutputOwner(newJob));
  assert.deepEqual(recoveredOutputRefs.map(item => ({ artifactId: item.artifactId, role: item.role })),
    [{ artifactId: restoredDelivery.receipt.artifactId, role: "host-output" }]);

  const audio = reference.video.decoded.audio!;
  const pcm = decodeAudio("approved.mp4", audio), recoveredPcm = decodeAudio("recovered.mp4", restoredReport.video.decoded.audio!);
  assert.ok(recoveredPcm.equals(pcm));
  const estimates = await verifyShortAudio({ pcm, sampleRate: audio.sampleRate, fps, stems: shortClips.map(({ role, clip }) => {
    const item = inputs.find(input => input.role === role)!;
    return { role, clip, bytes: retainedAudio.get(item.artifactId)! };
  }) });
  Object.assign(evidence, { status: "passed", audioWitnesses: estimates,
    comparison: { ...recovery.comparison, frames: durationFrames, durationSeconds, channels: audio.channels,
      sampleRate: audio.sampleRate, audioSamples: audio.samples, restoredFromSnapshotHash: restored.snapshotHash,
      parentRevisionId: restored.parentRevisionId, decodedAudioIdentical: true, timelineIdentical: true, captionsIdentical: true,
      sourceInputsRecoveredWithoutReimport: true, approvedDeliveryRetained: true, failedJobUnchanged: true, recoveredOutputRefs } });
  console.log("Verified missing background audio fails a real admitted delivery without publishing or changing the approved video.");
  console.log("Verified explicit recovery after reopen preserves the approved timeline, subtitles, pixels and stereo PCM under a new job.");
} catch (error) {
  Object.assign(evidence, { status: "failed", failure: error instanceof Error ? error.stack : String(error) });
  throw error;
} finally {
  try { await host?.close(); }
  finally {
    try { await save("evidence.json", evidence); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}
