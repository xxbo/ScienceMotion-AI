import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PNG } from "pngjs";
import { BlenderRuntimeError, runBlenderRuntimeProbe } from "../src/platform/blender-runtime";

const { values } = parseArgs({ options: {
  blender: { type: "string", default: "/usr/bin/blender" },
  "cgroup-parent": { type: "string" },
  "local-smoke": { type: "boolean", default: false },
} });
const binary = values.blender, cgroupParent = values["cgroup-parent"], local = values["local-smoke"];
assert.equal(process.platform, "linux", "Blender runtime acceptance requires Linux");
assert.ok(isAbsolute(binary), "Pass an absolute --blender path");
assert.ok(local ? !cgroupParent : cgroupParent && isAbsolute(cgroupParent),
  "Pass a delegated --cgroup-parent for full acceptance, or explicitly select --local-smoke");

const output = resolve("out/blender-runtime");
const outputFiles = ["blender.png", "recovered.png"];
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const evidence: Record<string, unknown> = {
  schemaVersion: "1.0.0", status: "running", assurance: local ? "local-process-smoke" : "delegated-cgroup-v2",
};
await mkdir(output, { recursive: true });
for (const file of outputFiles) await rm(join(output, file), { force: true });
const scratch = await mkdtemp(join(tmpdir(), "sciencemotion-blender-acceptance-"));
const options = { binary, cgroupParent, temporaryDirectory: scratch };

type Probe = Awaited<ReturnType<typeof runBlenderRuntimeProbe>>;
type Cleanup = Probe["evidence"]["cleanup"];
const expectedEnforcement = local ? "rlimit-cpu" : "cgroup-v2";
const initialCgroups = async () => (await readdir(cgroupParent!)).filter(n => n.startsWith("sciencemotion-render-")).sort();
let initial: string[] = [];

async function clean(cleanup: Cleanup | undefined) {
  assert.deepEqual(cleanup, { workDirectoryRemoved: true, descendantsReaped: true, cgroupRemoved: local ? null : true });
  assert.deepEqual(await readdir(scratch), [], "The private job directories must be empty after each attempt");
  if (cgroupParent) assert.deepEqual(await initialCgroups(), initial, "No owned cgroup may be left behind");
}

function imageWitness(bytes: Uint8Array) {
  const png = PNG.sync.read(Buffer.from(bytes));
  assert.deepEqual([png.width, png.height], [96, 64]);
  let foreground = 0, background = 0;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
    if (r > 130 && r - g > 65 && r - b > 65) foreground++;
    if (b > 50 && b - r > 25 && b - g > 18 && r < 50) background++;
    assert.equal(png.data[i + 3], 255);
  }
  assert.ok(foreground > 500 && background > 2000, "Expected the orange sphere and blue background, not a blank frame");
  return { width: png.width, height: png.height, rgbaHash: sha(png.data), foreground, background };
}

async function verify(probe: Probe) {
  const checked = probe.evidence;
  assert.equal(checked.version, "4.3.2");
  assert.equal(checked.headless, true);
  assert.equal(checked.offline, true);
  assert.deepEqual(checked.networkInterfaces, ["lo"]);
  assert.match(checked.networkNamespace, /^net:\[\d+\]$/);
  assert.match(checked.guardianNetworkNamespace, /^net:\[\d+\]$/);
  assert.equal(checked.networkNamespace === checked.guardianNetworkNamespace, checked.networkMode === "inherited",
    "The payload must inherit a private network or enter a different network namespace");
  assert.equal(checked.engine, "CYCLES");
  assert.equal(checked.device, "CPU");
  assert.equal(checked.threads, 1);
  assert.equal(checked.resources.enforcement, expectedEnforcement);
  assert.ok(BigInt(checked.resources.cpuUsageUsec ?? "-1") > 0n);
  if (cgroupParent) {
    assert.equal(checked.resources.cpuMax, "100000 100000");
    assert.equal(checked.resources.memoryBytes, 2 * 1024 ** 3);
    assert.equal(checked.resources.memorySwapMax, "0");
    assert.equal(checked.resources.memoryOomKills, "0");
  }
  assert.equal(checked.output.sha256, sha(probe.png));
  assert.equal(checked.output.sizeBytes, probe.png.byteLength);
  await clean(checked.cleanup);
  return imageWitness(probe.png);
}

async function failure(args: Parameters<typeof runBlenderRuntimeProbe>[0], code: string) {
  try {
    await runBlenderRuntimeProbe({ ...options, ...args });
  } catch (err) {
    if (!(err instanceof BlenderRuntimeError)) throw err;
    assert.equal(err.code, code, err.message);
    assert.ok(err.details, "The guardian must return cleanup and resource evidence for an exercised failure");
    await clean(err.details.cleanup);
    return err.details;
  }
  assert.fail("The failed probe must not return a PNG");
}

try {
  if (cgroupParent) initial = await initialCgroups();
  evidence.checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  const first = await runBlenderRuntimeProbe(options);
  const before = await verify(first);
  evidence.render = { ...first.evidence, image: before };

  const cpuTimeMs = 5000;
  const limited = await failure({ cpuTimeMs, stressCpu: true }, "BLENDER_RUNTIME_CPU_LIMIT");
  assert.equal(limited.stressReached, true, "The Blender payload must reach the CPU test, not fail at startup");
  assert.equal(limited.resources?.enforcement, expectedEnforcement);
  assert.ok(BigInt(limited.resources?.cpuUsageUsec ?? "-1") >= BigInt(cpuTimeMs) * 1000n);
  evidence.cpuLimit = { code: "BLENDER_RUNTIME_CPU_LIMIT", returnedPng: false, ...limited };

  const timedOut = await failure({ timeoutMs: 1500, stressCpu: true }, "BLENDER_RUNTIME_TIMEOUT");
  evidence.timeout = { code: "BLENDER_RUNTIME_TIMEOUT", returnedPng: false, ...timedOut };

  const recovered = await runBlenderRuntimeProbe(options);
  const after = await verify(recovered);
  assert.deepEqual(after, before, "The same fixture must have identical decoded pixels after failed runs");
  evidence.recovery = { ...recovered.evidence, image: after, matchingDecodedPixels: true };
  await Promise.all([writeFile(join(output, outputFiles[0]), first.png), writeFile(join(output, outputFiles[1]), recovered.png)]);
  evidence.status = "passed";
} catch (err) {
  evidence.status = "failed";
  evidence.failure = err instanceof Error ? err.stack : String(err);
  if (err instanceof BlenderRuntimeError) evidence.runtimeError = { code: err.code, details: err.details };
  throw err;
} finally {
  try {
    await writeFile(join(output, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

console.log("Verified a real 96 x 64 Cycles CPU PNG with Blender 4.3.2, headless and on a loopback-only network namespace.");
console.log("Typed CPU limit and wall deadline returned no image. Owned subprocesses and private job files were cleaned.");
console.log("A second render matched all decoded pixels after both failures. Enforcement: " + expectedEnforcement + ".");
