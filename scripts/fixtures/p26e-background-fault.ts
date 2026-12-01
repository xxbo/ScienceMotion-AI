import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ArtifactRecord } from "../../src/contracts/artifact";
import { FileSystemArtifactStore } from "../../src/platform/artifact-store";
import { readPcmWav } from "../../src/platform/wav-input";

type MissingBackground = { record: ArtifactRecord; sha256: string; byteLength: number };

/** Fixture-only temporary read failure for one verified stereo WAV, never a general Host recovery API. */
export async function withMissingBackground<T>({ directory, quarantineDirectory, artifactId }: {
  directory: string; quarantineDirectory: string; artifactId: string;
}, operation: (witness: MissingBackground) => Promise<T>): Promise<T> {
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(artifactId)?.[1];
  assert.ok(sha256, "Expected the approved background's full content-addressed artifact ID");
  assert.equal(dirname(resolve(directory)), resolve(quarantineDirectory), "Host must be a direct fixture child");
  assert.ok(basename(quarantineDirectory).startsWith("sciencemotion-"), "Expected a ScienceMotion fixture temp root");
  assert.ok((await lstat(quarantineDirectory)).isDirectory() && (await lstat(directory)).isDirectory(),
    "Fixture root and Host must be physical directories");
  const parent = await realpath(quarantineDirectory), host = await realpath(directory);
  assert.equal(dirname(parent), await realpath(tmpdir()), "Fault fixture must be isolated under the system temp directory");
  assert.equal(dirname(host), parent, "Fixture Host escaped the temporary root");

  const artifactDirectory = join(host, "artifacts"), store = new FileSystemArtifactStore(artifactDirectory);
  const blob = join(artifactDirectory, "blobs", sha256.slice(0, 2), sha256);
  assert.equal(await realpath(blob), blob, "CAS blob path must not traverse a symlink");
  assert.ok((await lstat(blob)).isFile(), "CAS blob must be a regular file");
  const record = await store.get(artifactId), original = await store.read(artifactId);
  assert.ok(record?.kind === "audio" && record.mediaType === "audio/wav" && original,
    "Expected an intact retained background WAV");
  assert.equal(original.byteLength, record.sizeBytes);
  assert.equal(readPcmWav(original).channels, 2, "Only the stereo background can be withheld in this fixture");

  const quarantine = await mkdtemp(join(parent, "withheld-bg-")), backup = join(quarantine, "original.wav");
  let moved = false;
  const errors: unknown[] = [];
  let result!: T;
  try {
    await rename(blob, backup);
    moved = true;
    const backedUp = await readFile(backup);
    assert.equal(createHash("sha256").update(backedUp).digest("hex"), sha256);
    assert.deepEqual(backedUp, Buffer.from(original));
    assert.equal(await store.read(artifactId), undefined, "Background bytes should be absent during fault injection");
    assert.deepEqual(await store.get(artifactId), record, "Fault must not alter artifact metadata");
    result = await operation({ record: structuredClone(record), sha256, byteLength: original.byteLength });
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      if (moved) {
        // Link atomically without overwriting an unexpected file in the Host. Keep the backup
        // until the public store confirms the exact bytes and untouched metadata again.
        assert.deepEqual(await readFile(backup), Buffer.from(original), "Quarantined WAV bytes changed");
        try { await link(backup, blob); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        assert.equal(await realpath(blob), blob);
        assert.ok((await lstat(blob)).isFile());
        assert.deepEqual(await store.read(artifactId), original, "Recovery changed retained WAV bytes");
        assert.deepEqual(await store.get(artifactId), record, "Recovery changed retained WAV metadata");
      }
      await rm(quarantine, { recursive: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 1) throw new AggregateError(errors, "Background fault operation and restoration both failed");
  if (errors.length === 1) throw errors[0];
  return result;
}
