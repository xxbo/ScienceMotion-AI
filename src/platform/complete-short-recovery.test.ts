import assert from "node:assert/strict";
import { mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withMissingBackground } from "../../scripts/fixtures/p26e-background-fault";
import { FileSystemArtifactStore } from "./artifact-store";

function stereoWav() {
  const bytes = Buffer.alloc(60);
  bytes.write("RIFF"); bytes.writeUInt32LE(52, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(48_000, 24); bytes.writeUInt32LE(48_000 * 4, 28);
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(16, 40);
  bytes.writeInt16LE(100, 46);
  return new Uint8Array(bytes);
}

async function fixture<T>(run: (context: Awaited<ReturnType<typeof seed>>) => Promise<T>) {
  const quarantineDirectory = await mkdtemp(join(tmpdir(), "sciencemotion-recovery-test-"));
  try { return await run(await seed(quarantineDirectory)); }
  finally { await rm(quarantineDirectory, { recursive: true, force: true }); }
}

async function seed(quarantineDirectory: string) {
  const directory = join(quarantineDirectory, "host"), artifactDirectory = join(directory, "artifacts");
  const store = new FileSystemArtifactStore(artifactDirectory), bytes = stereoWav();
  const record = await store.put({ bytes, kind: "audio", mediaType: "audio/wav" });
  const video = await store.put({ bytes: new Uint8Array([73, 18]), kind: "video", mediaType: "video/mp4" });
  return { store, bytes, record, video, options: { directory, quarantineDirectory, artifactId: record.id },
    blob: join(artifactDirectory, "blobs", record.contentHash.slice(0, 2), record.contentHash) };
}

test("a retained background can be temporarily withheld without altering publication or other bytes", async () => fixture(async f => {
  const prior = await f.store.list();
  const observed = await withMissingBackground(f.options, async witness => {
    assert.equal(await f.store.read(f.record.id), undefined);
    assert.deepEqual(await f.store.list(), prior);
    assert.deepEqual(await f.store.read(f.video.id), new Uint8Array([73, 18]));
    assert.deepEqual(witness, { record: f.record, sha256: f.record.contentHash, byteLength: f.bytes.length });
    return "failure observed";
  });
  assert.equal(observed, "failure observed");
  assert.deepEqual(await f.store.read(f.record.id), f.bytes);
  assert.deepEqual(await f.store.list(), prior);
  assert.deepEqual(await readdir(f.options.quarantineDirectory), ["host"]);
}));

test("background recovery restores exact retained bytes and propagates a failed fixture operation", async () => fixture(async f => {
  const outcome = new Error("test operation aborted");
  await assert.rejects(withMissingBackground(f.options, async () => {
    assert.equal(await f.store.read(f.record.id), undefined);
    throw outcome;
  }), error => error === outcome);
  assert.deepEqual(await f.store.read(f.record.id), f.bytes);
  assert.deepEqual(await f.store.get(f.record.id), f.record);
  assert.deepEqual(await readdir(f.options.quarantineDirectory), ["host"]);
}));

test("fault fixture refuses escaped or symlinked CAS paths before withholding bytes", async () => fixture(async f => {
  const cannotRun = async () => assert.fail("Fault callback should not run");
  await assert.rejects(withMissingBackground({ ...f.options, directory: join(f.options.directory, "nested") }, cannotRun), /direct fixture child/);
  await assert.rejects(withMissingBackground({ ...f.options, artifactId: "sha256:short" }, cannotRun), /content-addressed/);
  const target = f.blob + ".real";
  await rename(f.blob, target);
  await symlink(target, f.blob);
  await assert.rejects(withMissingBackground(f.options, cannotRun), /must not traverse a symlink/);
  assert.deepEqual(await f.store.read(f.record.id), f.bytes);
  assert.deepEqual(await readdir(f.options.quarantineDirectory), ["host"]);
}));
