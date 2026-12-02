import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { CreativeHost, CreativeSession, SnapshotReceipt } from "../src/contracts/creative-host";
import type { EpisodePackage } from "../src/contracts/episode";
import type { ProjectDocument } from "../src/contracts/project";
import type { ProviderAdapter, ProviderIngressReceipt, ProviderIngressResult, ProviderOutcome } from "../src/contracts/provider-ingress";
import type { RenderJobRecord } from "../src/contracts/render-job";
import { FileSystemArtifactReferenceStore, LocalArtifactLifecycleManager } from "../src/platform/artifact-lifecycle";
import { FileSystemArtifactStore } from "../src/platform/artifact-store";
import { openCreativeHost } from "../src/platform/creative-host";
import { createProviderIngress } from "../src/platform/provider-ingress";
import { replayProviderInvocation } from "../src/platform/provider-replay";
import type { ProjectSnapshot } from "../src/platform/project-snapshots";

const destination = resolve("out/provider-replay-evidence");
const fixtures = "scripts/fixtures/p3-1-d";
const legacyEpisode = "episodes/cpu-cache/episode.json";
const trial = "docs/ai-trials/p1-4-water-loop-2026-11-24";
const archivedVideo = "water-loop/approved/delivery.mp4";
const archivedApproval = "water-loop/approved.json";
const historicalArtifactId = "sha256:10265c8ee00b3731b70f7d3d44662b64ba953278279a3d7875b48c43084e1b49";
const adapter = { id: "offline.replay-fixture", version: "1.0.0" };
const projectId = "p31d-legacy-compatible", snapshotId = "approved-baseline";
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const parse = <T = unknown>(bytes: Uint8Array): T => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
const fingerprint = (bytes: Uint8Array) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.byteLength });
const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const flipByte = (bytes: Uint8Array) => { const copy = new Uint8Array(bytes); copy[0] ^= 1; return copy; };
const marker = {
  providerError: "synthetic-private-provider-error/失败",
  credential: "synthetic-private-credential/canary",
  cancellation: "synthetic-private-cancellation/取消",
  lateResponse: "synthetic-private-late-output/迟到",
  lateError: "synthetic-private-late-error/拒绝",
};

function deferred<T>() {
  let resolvePromise!: (value: T) => void, rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function within<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Offline fixture wait expired")), 5_000);
  });
  try { return await Promise.race([work, guard]); }
  finally { clearTimeout(timer); }
}

let phase = "setup", host: CreativeHost | undefined, callId = 0, rendererCalls = 0, fetchAttempts = 0;
const originalFetch = globalThis.fetch;
const renderer = {
  id: "offline.replay-compatibility", version: "1.0.0",
  async renderPreview(): Promise<never> { rendererCalls++; throw new Error("Unexpected offline render"); },
  async renderVideo(): Promise<never> { rendererCalls++; throw new Error("Unexpected offline render"); },
};
const editTools = ["project.create", "project.scene.create", "project.patch.apply", "project.snapshot.save"];
const readTools = ["project.inspect", "project.snapshot.inspect"];
const createEditor = () => host!.createSession({
  projectId, permissions: ["project.read", "project.write", "artifact.read", "snapshot.read", "snapshot.write"],
  toolIds: [...editTools, ...readTools],
});
const createReader = () => host!.createSession({ projectId, permissions: ["project.read", "snapshot.read"], toolIds: readTools });
async function invoke<T>(session: CreativeSession, toolId: string, input: unknown) {
  const result = await session.invoke({ toolId, toolVersion: "1.0.0", input, runId: "p3-1-d", callId: String(++callId) });
  assert.ok(result.ok, "Legacy Host call failed");
  return result.output as T;
}

await mkdir(destination, { recursive: true });
await rm(join(destination, "evidence.json"), { force: true });
const temporary = await mkdtemp(join(tmpdir(), "sciencemotion-provider-replay-"));
const directory = join(temporary, "host");
const store = new FileSystemArtifactStore(join(directory, "artifacts"));
const refs = new FileSystemArtifactReferenceStore(join(directory, "references"));
const report: Record<string, unknown> = { schemaVersion: "1.0.0", status: "running" };

const validateLegacy = () => execFileSync(process.execPath, ["scripts/validate-episode.mjs", legacyEpisode], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 64 * 1024,
});
async function captureProtectedState(session: CreativeSession) {
  return {
    project: await invoke<ProjectDocument>(session, "project.inspect", {}),
    snapshot: await invoke<ProjectSnapshot>(session, "project.snapshot.inspect", { snapshotId }),
    approvedBytes: await store.read(historicalArtifactId),
    artifacts: await store.list(),
    // Snapshot inspection intentionally adds a tool-run input audit ref each time. Compare the actual retention owners.
    references: (await refs.list()).filter(ref => ref.ownerType === "project" || ref.ownerType === "snapshot")
      .sort((a, b) => a.id.localeCompare(b.id)),
    jobs: await session.jobs.list(),
  };
}
async function persistedReceipt(name: string, result: ProviderIngressResult): Promise<unknown> {
  const path = join(temporary, name + ".json");
  await writeFile(path, serialize(result.receipt), { mode: 0o600, flag: "wx" });
  return parse(await readFile(path));
}

try {
  globalThis.fetch = async () => { fetchAttempts++; throw new Error("Unexpected fetch during offline replay acceptance"); };

  phase = "legacy-baseline";
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  assert.match(checkout, /^[a-f0-9]{40}$/);
  const [episodeBytes, approvalBytes, manifestBytes, approvedBytes] = await Promise.all([
    readFile(legacyEpisode), readFile(join(trial, archivedApproval)), readFile(join(trial, "manifest.json")),
    readFile(join(trial, archivedVideo)),
  ]);
  const beforeValidation = validateLegacy();
  assert.match(beforeValidation, /Schema and cross-reference validation passed/);
  const episode = parse<EpisodePackage>(episodeBytes);
  assert.equal(episode.episode.id, "cpu-cache-intro-zh");
  type HistoricSnapshot = RenderJobRecord["input"]["snapshot"];
  const approval = parse<{ snapshot: HistoricSnapshot; video: { job: RenderJobRecord } }>(approvalBytes);
  const manifest = parse<{ approved: HistoricSnapshot; files: Record<string, { sha256: string; bytes: number }> }>(manifestBytes);
  const historicJob = approval.video.job, historicReceipt = historicJob.result, approvedFingerprint = fingerprint(approvedBytes);
  assert.equal(historicJob.state, "succeeded");
  assert.equal(historicJob.outcomeUnknown, false);
  assert.deepEqual(historicJob.input.snapshot, approval.snapshot);
  assert.deepEqual(manifest.approved, approval.snapshot);
  assert.deepEqual(manifest.files[archivedVideo], { sha256: approvedFingerprint.sha256, bytes: approvedFingerprint.byteLength });
  assert.deepEqual(manifest.files[archivedApproval], { sha256: fingerprint(approvalBytes).sha256, bytes: approvalBytes.byteLength });
  assert.ok(historicReceipt);
  assert.deepEqual({ id: historicReceipt.artifactId, sha256: historicReceipt.contentHash, byteLength: historicReceipt.sizeBytes,
    mediaType: historicReceipt.mediaType }, { id: historicalArtifactId, ...approvedFingerprint, mediaType: "video/mp4" });
  assert.equal(historicalArtifactId, "sha256:" + approvedFingerprint.sha256);

  // Retain the repository's pre-approved render by its original immutable blob identity before running providers.
  const artifact = await store.put({ bytes: approvedBytes, kind: "video", mediaType: "video/mp4",
    provenance: { projectId }, metadata: { historicalApprovalSnapshotId: approval.snapshot.id } });
  assert.equal(artifact.id, historicalArtifactId);
  const lifecycle = new LocalArtifactLifecycleManager(store, refs);
  const seedGrant = await lifecycle.attach({ artifactId: historicalArtifactId, ownerType: "tool-run",
    ownerId: JSON.stringify([projectId, "p3-1-d", "trusted-archive-seed"]), role: "host-input" });
  host = await openCreativeHost({ directory, renderer });
  const editor = createEditor();
  await invoke(editor, "project.create", { name: "Legacy Project Graph compatibility", episodeId: episode.episode.id, durationFrames: 24 });
  await invoke(editor, "project.scene.create", { sceneId: "legacy-scene", name: "Legacy scene", durationFrames: 24 });
  const project = await invoke<ProjectDocument>(editor, "project.inspect", {});
  assert.equal(project.schemaVersion, "1.1.0");
  await invoke(editor, "project.patch.apply", { schemaVersion: "1.2.0", projectId, baseRevisionId: project.revisions.at(-1)!.id,
    patches: [{ op: "add-asset", asset: { id: "approved-delivery", kind: "video", uri: artifact.uri, contentHash: artifact.contentHash } }] });
  assert.equal(await refs.detach(seedGrant.id), true);
  const committed = await invoke<ProjectDocument>(editor, "project.inspect", {});
  const saved = await invoke<SnapshotReceipt>(editor, "project.snapshot.save", { snapshotId, revisionId: committed.revisions.at(-1)!.id });
  const reader = createReader(), before = await captureProtectedState(reader);
  assert.equal(before.snapshot.id, saved.id);
  assert.equal(before.snapshot.contentHash, saved.contentHash);
  assert.deepEqual(before.snapshot.document, committed);
  assert.equal(committed.editorial?.episodeId, episode.episode.id);
  assert.ok(before.approvedBytes && sameBytes(before.approvedBytes, approvedBytes));
  assert.deepEqual(before.artifacts.map(item => item.id), [historicalArtifactId]);
  const referenceOwnerTypes = before.references.map(item => item.ownerType).sort();
  assert.deepEqual(referenceOwnerTypes, ["project", "snapshot"]);
  assert.ok(before.references.every(item => item.artifactId === historicalArtifactId && item.id !== seedGrant.id));
  assert.equal(before.jobs.total, 0);

  const unchangedAfter: string[] = [];
  async function verifyUnchanged(label: string, session = reader) {
    assert.deepEqual(await captureProtectedState(session), before, "Retained project or delivery state changed");
    unchangedAfter.push(label);
  }

  phase = "persisted-replay";
  // All three files are separate inputs. Replay gets no live adapter or access to the Host.
  const [storedReceipt, request, output] = await Promise.all([
    readFile(join(fixtures, "receipt.json")).then(bytes => parse<ProviderIngressReceipt>(bytes)),
    readFile(join(fixtures, "request.txt")), readFile(join(fixtures, "output.txt")),
  ]);
  const replayInput = { receipt: storedReceipt, adapter, request, output };
  const replayed = replayProviderInvocation(replayInput);
  assert.equal(replayed.status, "replayed");
  assert.deepEqual(replayed.receipt, storedReceipt);
  assert.deepEqual(storedReceipt.request, fingerprint(request));
  assert.deepEqual(storedReceipt.output, fingerprint(output));
  assert.deepEqual(storedReceipt.outcome, { status: "succeeded" });
  assert.ok(replayed.output && replayed.output !== output && sameBytes(replayed.output, output));
  replayed.output[0] ^= 1;
  const replayedAgain = replayProviderInvocation(replayInput);
  assert.equal(replayedAgain.status, "replayed");
  assert.ok(replayedAgain.output && sameBytes(replayedAgain.output, output));
  assert.deepEqual(replayedAgain.receipt, storedReceipt);
  assert.equal(await store.findByHash(fingerprint(output).sha256), undefined);
  await verifyUnchanged("persisted-success");

  phase = "tampered-replay";
  type ReplayInput = Parameters<typeof replayProviderInvocation>[0];
  type RejectionCode = Extract<ReturnType<typeof replayProviderInvocation>, { status: "rejected" }>["code"];
  const rejections: { scenario: string; code: RejectionCode }[] = [];
  function reject(scenario: string, input: ReplayInput, code: RejectionCode) {
    assert.deepEqual(replayProviderInvocation(input), { status: "rejected", code });
    rejections.push({ scenario, code });
  }
  const corrupt = { ...storedReceipt, outcome: { ...storedReceipt.outcome, privateError: marker.providerError } };
  const corruptPath = join(temporary, "tampered-receipt.json");
  await writeFile(corruptPath, serialize(corrupt), { mode: 0o600 });
  reject("receipt-extra-field", { ...replayInput, receipt: parse(await readFile(corruptPath)) }, "PROVIDER_REPLAY_RECEIPT_INVALID");
  reject("receipt-invalid-outcome", { ...replayInput, receipt: { ...storedReceipt, attempted: false } }, "PROVIDER_REPLAY_RECEIPT_INVALID");
  reject("adapter-id", { ...replayInput, adapter: { ...adapter, id: "offline.other" } }, "PROVIDER_REPLAY_ADAPTER_MISMATCH");
  reject("adapter-version", { ...replayInput, adapter: { ...adapter, version: "1.0.1" } }, "PROVIDER_REPLAY_ADAPTER_MISMATCH");
  reject("request-byte", { ...replayInput, request: flipByte(request) }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  reject("request-length", { ...replayInput, request: request.subarray(1) }, "PROVIDER_REPLAY_REQUEST_MISMATCH");
  reject("output-missing", { receipt: storedReceipt, adapter, request }, "PROVIDER_REPLAY_OUTPUT_MISSING");
  reject("output-byte", { ...replayInput, output: flipByte(output) }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  reject("output-length", { ...replayInput, output: output.subarray(1) }, "PROVIDER_REPLAY_OUTPUT_MISMATCH");
  await verifyUnchanged("tampered-replay");

  const config = { adapterId: adapter.id, adapterVersion: adapter.version, timeoutMs: 3_000,
    maxRequestBytes: request.byteLength, maxResponseBytes: output.byteLength, maxCalls: 2, maxConcurrentCalls: 1 };
  const ingress = (invokeAdapter: ProviderAdapter["invoke"], timeoutMs = config.timeoutMs) =>
    createProviderIngress({ ...config, timeoutMs }, [{ ...adapter, invoke: invokeAdapter }]);
  const dispatches = { failure: 0, responseLimit: 0, cancellation: 0, deadline: 0 };
  type TerminalOutcome = Exclude<ProviderOutcome, { status: "succeeded" }>;
  const outcomes: { scenario: string; outcome: TerminalOutcome; attempted: boolean; replay: "replayed" | "request-unverifiable" }[] = [];
  async function preserveTerminal(scenario: string, result: ProviderIngressResult, outcome: TerminalOutcome, attempted: boolean,
    verifiable = true) {
    assert.deepEqual(result.receipt.outcome, outcome);
    assert.equal(result.receipt.attempted, attempted);
    assert.equal(Object.hasOwn(result, "output"), false);
    assert.equal(Object.hasOwn(result.receipt, "output"), false);
    const receipt = await persistedReceipt(scenario, result);
    if (verifiable) {
      assert.deepEqual(result.receipt.request, fingerprint(request));
      assert.deepEqual(replayProviderInvocation({ receipt, adapter, request }), { status: "replayed", receipt: result.receipt });
    } else {
      assert.equal(Object.hasOwn(result.receipt, "request"), false);
      reject(scenario, { receipt, adapter, request }, "PROVIDER_REPLAY_REQUEST_UNVERIFIABLE");
    }
    outcomes.push({ scenario, outcome, attempted, replay: verifiable ? "replayed" : "request-unverifiable" });
    await verifyUnchanged(scenario);
    return receipt;
  }

  phase = "bounded-ingress-failure";
  const failure = await within(ingress(() => {
    dispatches.failure++;
    throw new Error(marker.providerError, { cause: new Error(marker.credential) });
  }).invoke(request));
  const failedReceipt = await preserveTerminal("provider-failure", failure, { status: "failed", code: "PROVIDER_FAILURE" }, true);
  reject("failed-output-unexpected", { receipt: failedReceipt, adapter, request, output }, "PROVIDER_REPLAY_OUTPUT_UNEXPECTED");
  const oversized = Buffer.concat([output, Buffer.from([1])]);
  const sizeFailure = await within(ingress(() => { dispatches.responseLimit++; return oversized; }).invoke(request));
  await preserveTerminal("response-limit", sizeFailure, { status: "failed", code: "PROVIDER_RESPONSE_LIMIT" }, true);
  assert.equal(await store.findByHash(fingerprint(oversized).sha256), undefined);

  phase = "cancel-and-late-success";
  const cancelledSignal = new AbortController();
  cancelledSignal.abort(marker.cancellation);
  const cancelEntered = deferred<AbortSignal>(), lateSuccess = deferred<Uint8Array>();
  const cancellable = ingress((_bytes, signal) => {
    dispatches.cancellation++;
    cancelEntered.resolve(signal);
    return lateSuccess.promise;
  });
  await preserveTerminal("pre-cancelled-request", await within(cancellable.invoke(request, { signal: cancelledSignal.signal })),
    { status: "cancelled", code: "PROVIDER_CANCELLED" }, false, false);
  assert.equal(dispatches.cancellation, 0);
  const activeController = new AbortController();
  const active = cancellable.invoke(request, { signal: activeController.signal });
  const providerCancel = await within(cancelEntered.promise);
  assert.equal(providerCancel.aborted, false);
  activeController.abort(marker.cancellation);
  const cancelled = await within(active);
  assert.equal(providerCancel.aborted, true);
  const cancelReceipt = await preserveTerminal("active-cancellation", cancelled, { status: "cancelled", code: "PROVIDER_CANCELLED" }, true);
  await preserveTerminal("busy-after-cancellation", await within(cancellable.invoke(request)), { status: "rejected", code: "PROVIDER_BUSY" }, false);
  const lateBytes = Buffer.from(marker.lateResponse);
  assert.ok(lateBytes.byteLength <= config.maxResponseBytes);
  lateSuccess.resolve(lateBytes);
  await yieldTurn();
  assert.deepEqual(cancelled, { receipt: cancelReceipt });
  assert.equal(await store.findByHash(fingerprint(lateBytes).sha256), undefined);
  await verifyUnchanged("late-success-after-cancellation");

  phase = "deadline-and-late-rejection";
  const deadlineEntered = deferred<AbortSignal>(), lateRejection = deferred<Uint8Array>();
  const bounded = ingress((_bytes, signal) => {
    dispatches.deadline++;
    deadlineEntered.resolve(signal);
    return lateRejection.promise;
  }, 75);
  const expiring = bounded.invoke(request);
  const providerDeadline = await within(deadlineEntered.promise);
  assert.equal(providerDeadline.aborted, false);
  const expired = await within(expiring);
  assert.equal(providerDeadline.aborted, true);
  const deadlineReceipt = await preserveTerminal("deadline", expired, { status: "timed-out", code: "PROVIDER_DEADLINE" }, true);
  await preserveTerminal("busy-after-deadline", await within(bounded.invoke(request)), { status: "rejected", code: "PROVIDER_BUSY" }, false);
  let unhandledRejections = 0;
  const unhandled = () => { unhandledRejections++; };
  process.on("unhandledRejection", unhandled);
  try {
    lateRejection.reject(new Error(marker.lateError, { cause: new Error(marker.credential) }));
    await yieldTurn();
    await yieldTurn();
  } finally { process.off("unhandledRejection", unhandled); }
  assert.equal(unhandledRejections, 0);
  assert.deepEqual(expired, { receipt: deadlineReceipt });
  await verifyUnchanged("late-rejection-after-deadline");
  assert.deepEqual(dispatches, { failure: 1, responseLimit: 1, cancellation: 1, deadline: 1 });

  phase = "legacy-reopen";
  await host.close();
  host = await openCreativeHost({ directory, renderer });
  await verifyUnchanged("host-reopened", createReader());
  assert.equal(validateLegacy(), beforeValidation);
  assert.ok(sameBytes(await readFile(legacyEpisode), episodeBytes));
  assert.ok(sameBytes(await readFile(join(trial, archivedVideo)), approvedBytes));
  assert.equal(rendererCalls, 0);
  assert.equal(fetchAttempts, 0);
  await host.close();
  host = undefined;

  phase = "redacted-evidence";
  const evidence = {
    schemaVersion: "1.0.0", status: "passed",
    checkout,
    legacy: {
      episode: { id: episode.episode.id, path: legacyEpisode, ...fingerprint(episodeBytes), validatedBeforeAndAfter: true },
      projectSchemaVersion: "1.1.0", hostToolIds: [...editTools, ...readTools], snapshotReopened: true,
    },
    replay: { adapter, receiptPath: join(fixtures, "receipt.json"), request: fingerprint(request), output: fingerprint(output),
      successfulReplays: 2, detachedOutput: true, rejections },
    ingress: { outcomes, dispatches, unhandledRejections, lateSuccessDiscarded: true, lateRejectionObserved: true },
    retained: {
      deliveryPath: join(trial, archivedVideo),
      approvalPath: join(trial, archivedApproval),
      manifestPath: join(trial, "manifest.json"),
      historicalSnapshot: { id: approval.snapshot.id, revisionId: approval.snapshot.revisionId, contentHash: approval.snapshot.contentHash },
      historicalRenderJobId: historicJob.id,
      artifact: { id: historicalArtifactId, ...approvedFingerprint },
      localSnapshotId: snapshotId,
      referenceOwnerTypes,
      artifactCount: before.artifacts.length, renderJobCount: before.jobs.total,
      unchangedAfter,
    },
    rendererCalls, fetchAttempts,
  };
  const archive = serialize(evidence);
  for (const canary of [...Object.values(marker), request.toString("utf8").trim(), output.toString("utf8").trim()])
    assert.ok(canary.length > 0 && !archive.includes(canary), "Evidence must not disclose a canary");
  Object.assign(report, evidence);
  console.log("Verified strict offline provider replay, unchanged legacy Episode and Host paths, and exact retention of an approved MP4.");
} catch {
  // The phase is controlled vocabulary. Never archive or print assertion, adapter, request or response details.
  Object.assign(report, { status: "failed", phase });
  throw new Error("Offline provider replay acceptance failed in phase " + phase);
} finally {
  globalThis.fetch = originalFetch;
  try { await host?.close(); }
  finally {
    try { await writeFile(join(destination, "evidence.json"), serialize(report)); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  }
}
