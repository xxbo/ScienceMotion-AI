import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runBlenderRuntimeProbe, type BlenderRuntimeOptions } from "./blender-runtime";

test("a Blender probe rejects unbounded or relative operator options before running anything", { skip: process.platform !== "linux" }, async () => {
  const invalid: BlenderRuntimeOptions[] = [
    { binary: "blender" }, { cgroupParent: "jobs" }, { timeoutMs: 0 }, { timeoutMs: 120_001 },
    { cpuTimeMs: 4.5 }, { cpuTimeMs: Number.NaN }, { memoryBytes: 1024 ** 3 }, { stressCpu: true },
  ];
  for (const options of invalid) await assert.rejects(() => runBlenderRuntimeProbe(options), { code: "BLENDER_RUNTIME_CONFIG" });
});

test("explicit cgroup enforcement refuses an ordinary directory without falling back to a process limit",
  { skip: process.platform !== "linux" }, async () => {
  const parent = await mkdtemp(join(tmpdir(), "blender-no-cgroup-"));
  try {
    await assert.rejects(() => runBlenderRuntimeProbe({
      binary: "/bin/true", cgroupParent: parent, temporaryDirectory: parent,
    }), { code: "BLENDER_RUNTIME_RESOURCE_UNAVAILABLE" });
    assert.deepEqual(await readdir(parent), []);
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("a pre-cancelled Blender probe does not touch the binary or workspace", async () => {
  await assert.rejects(() => runBlenderRuntimeProbe({
    binary: "/not-an-executable", signal: AbortSignal.abort(),
  }), { code: "BLENDER_RUNTIME_CANCELLED" });
});
