import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, open, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { BlenderSharedShotInput } from "../renderers/blender/blender-shared-scene";

const supervisor = fileURLToPath(new URL("./blender-runtime-supervisor.py", import.meta.url));
const pngLimit = 1024 * 1024;

/** Trusted operator / acceptance options. Not a rendering or tool-supplied input API. */
export interface BlenderRuntimeOptions {
  binary?: string;
  cgroupParent?: string;
  cpuTimeMs?: number;
  memoryBytes?: number;
  timeoutMs?: number;
  temporaryDirectory?: string;
  /** Use a fixed CPU load after entering the Blender fixture to exercise an actual CPU stop. */
  stressCpu?: boolean;
  signal?: AbortSignal;
}

type RuntimeResources = {
  enforcement: "cgroup-v2" | "rlimit-cpu";
  cpuTimeMs: number;
  cpuUsageUsec?: string;
  cpuThrottledPeriods?: string;
  cpuMax?: string;
  memoryBytes?: number;
  memoryOomEvents?: string;
  memoryOomKills?: string;
  memorySwapMax?: string;
  processCpuLimitSeconds?: number;
};
interface GuardianReport {
  guardianPid: number;
  rendererPid?: number;
  networkMode: "created" | "inherited" | null;
  guardianNetworkNamespace: string | null;
  resources: RuntimeResources;
  cleanup: { descendantsReaped: boolean; cgroupRemoved: boolean | null };
  failure?: { code: string; message: string };
}

export interface BlenderRuntimeRunDetails extends Omit<GuardianReport, "cleanup" | "failure"> {
  stressReached: boolean;
  cleanup: GuardianReport["cleanup"] & { workDirectoryRemoved: boolean };
}
interface BlenderExecutionEvidence extends Omit<BlenderRuntimeRunDetails, "rendererPid" | "networkMode" | "guardianNetworkNamespace"> {
  schemaVersion: "1.0.0";
  version: string;
  headless: true;
  offline: true;
  networkInterfaces: ["lo"];
  networkNamespace: string;
  guardianNetworkNamespace: string;
  networkMode: "created" | "inherited";
  rendererPid: number;
  engine: "CYCLES";
  device: "CPU";
  threads: 1;
}
export interface BlenderRuntimeEvidence extends BlenderExecutionEvidence {
  width: 96;
  height: 64;
  output: { sha256: string; sizeBytes: number };
}
export interface BlenderSharedShotEvidence extends BlenderExecutionEvidence {
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  inputHash: string;
}
export interface BlenderSharedShotFrame { frame: number; png: Uint8Array; sha256: string }
export class BlenderRuntimeError extends Error {
  constructor(readonly code: string, message: string, readonly details?: BlenderRuntimeRunDetails) {
    super(message);
    this.name = "BlenderRuntimeError";
  }
}

const fail = (suffix: string, message: string, details?: BlenderRuntimeRunDetails): never => {
  throw new BlenderRuntimeError("BLENDER_RUNTIME_" + suffix, message, details);
};
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const absolute = (value: unknown): value is string => typeof value === "string" && isAbsolute(value) && !value.includes("\0");
const validNamespace = (value: unknown): value is string => typeof value === "string" && /^net:\[\d+\]$/.test(value);
const counter = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value);
const vector = (value: unknown) => Array.isArray(value) && value.length === 3 &&
  value.every(n => typeof n === "number" && Number.isFinite(Math.fround(n)));

interface Configuration {
  binary: string;
  cgroupParent?: string;
  cpuTimeMs: number;
  memoryBytes: number;
  timeoutMs: number;
  stressCpu: boolean;
}
type Workload = { kind: "probe" } | { kind: "shared-shot"; manifest: string };

async function configure(options: BlenderRuntimeOptions): Promise<Configuration> {
  if (process.platform !== "linux") fail("PLATFORM", "The Blender probe requires Linux");
  const binary = options.binary ?? "/usr/bin/blender", cgroupParent = options.cgroupParent;
  const timeoutMs = options.timeoutMs ?? 60_000, cpuTimeMs = options.cpuTimeMs ?? 30_000;
  const memoryBytes = options.memoryBytes ?? 2 * 1024 ** 3, stressCpu = options.stressCpu ?? false;
  if (!absolute(binary) || (cgroupParent !== undefined && !absolute(cgroupParent)) ||
      (options.temporaryDirectory !== undefined && !absolute(options.temporaryDirectory)) ||
      !positiveInteger(timeoutMs) || timeoutMs > 120_000 || !positiveInteger(cpuTimeMs) || cpuTimeMs > 90_000 ||
      !positiveInteger(memoryBytes) || memoryBytes > 8 * 1024 ** 3 ||
      (options.memoryBytes !== undefined && !cgroupParent) ||
      typeof stressCpu !== "boolean" || (stressCpu && cpuTimeMs > 10_000 && timeoutMs > 10_000))
    fail("CONFIG", "Use a trusted absolute Blender path and bounded CPU, memory and wall-time options");
  let executable: string;
  try { executable = await realpath(binary); await access(executable, constants.X_OK); }
  catch { return fail("BINARY", "The configured Blender executable is unavailable"); }
  if (cgroupParent) {
    const fs = await statfs(cgroupParent).catch(() => undefined);
    if (fs?.type !== 0x63677270) fail("RESOURCE_UNAVAILABLE", "A delegated cgroup v2 parent is required");
  }
  return { binary: executable, ...(cgroupParent ? { cgroupParent } : {}), cpuTimeMs, memoryBytes, timeoutMs, stressCpu };
}

async function readBounded(path: string, maxBytes: number) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await fd.stat();
    if (!s.isFile() || s.nlink !== 1 || !positiveInteger(s.size) || s.size > maxBytes) throw Error("Unbounded or nonregular output");
    const bytes = Buffer.alloc(s.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error("Truncated output");
      offset += bytesRead;
    }
    if ((await fd.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) throw Error("Output grew during verification");
    return bytes;
  } finally { await fd.close(); }
}

function reportFrom(raw: string, pid: number | undefined, config: Configuration): GuardianReport | undefined {
  try {
    if (raw.length > 4096) return;
    const value = JSON.parse(raw) as GuardianReport;
    if (value.guardianPid !== pid || !positiveInteger(pid) ||
        (value.rendererPid !== undefined && !positiveInteger(value.rendererPid)) ||
        value.resources?.enforcement !== (config.cgroupParent ? "cgroup-v2" : "rlimit-cpu") ||
        value.resources.cpuTimeMs !== config.cpuTimeMs || typeof value.cleanup?.descendantsReaped !== "boolean" ||
        ![true, false, null].includes(value.cleanup.cgroupRemoved) ||
        (value.failure !== undefined && (!/^BLENDER_RUNTIME_[A-Z_]+$/.test(value.failure?.code) ||
          typeof value.failure.message !== "string" || value.failure.message.length > 1024))) return;
    return value;
  } catch { return; }
}

function resourceEvidence(report: GuardianReport, config: Configuration) {
  if (!counter(report.resources.cpuUsageUsec) || BigInt(report.resources.cpuUsageUsec) <= 0n) return false;
  if (!config.cgroupParent) return report.cleanup.cgroupRemoved === null &&
    report.resources.processCpuLimitSeconds === Math.ceil(config.cpuTimeMs / 1000);
  return report.cleanup.cgroupRemoved === true && report.resources.cpuMax === "100000 100000" &&
    typeof report.resources.memoryBytes === "number" && report.resources.memoryBytes > 0 &&
    report.resources.memoryBytes <= config.memoryBytes && report.resources.memorySwapMax === "0" &&
    report.resources.memoryOomEvents === "0" && report.resources.memoryOomKills === "0";
}

async function executeBlender<T>(
  options: BlenderRuntimeOptions, workload: Workload,
  consume: (directory: string, evidence: BlenderExecutionEvidence, fixture: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  if (options.signal?.aborted) fail("CANCELLED", "Blender probe was cancelled before launch");
  const config = await configure(options);
  const directory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), "sciencemotion-blender-"));
  let details: BlenderRuntimeRunDetails | undefined;
  try {
    if (workload.kind === "shared-shot") await writeFile(join(directory, "shot.json"), workload.manifest, { flag: "wx", mode: 0o600 });
    if (options.signal?.aborted) fail("CANCELLED", "Blender probe was cancelled before launch");
    const child = spawn("/usr/bin/python3", ["-E", "-s", "-B", supervisor, String(process.pid), directory,
      JSON.stringify({ ...config, workload: workload.kind })], {
      stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    });
    let stopped: "TIMEOUT" | "CANCELLED" | undefined, finished = false, launchError = false;
    let reportText = "", diagnostics = "";
    child.stdout.setEncoding("utf8").on("data", (value: string) => { reportText = (reportText + value).slice(0, 4097); });
    child.stderr.setEncoding("utf8").on("data", (value: string) => { diagnostics = (diagnostics + value).slice(-8192); });
    child.once("error", () => { launchError = true; });
    child.once("exit", () => { finished = true; });
    const stop = (reason: "TIMEOUT" | "CANCELLED") => {
      if (finished || stopped) return;
      stopped = reason;
      // The guardian must remain alive to kill/reap even the renderer's detached descendants.
      child.kill("SIGTERM");
    };
    const cancel = () => stop("CANCELLED");
    const result = await new Promise<number | null>(resolve => {
      child.once("close", resolve);
      const deadline = setTimeout(() => stop("TIMEOUT"), config.timeoutMs);
      child.once("close", () => { clearTimeout(deadline); options.signal?.removeEventListener("abort", cancel); });
      options.signal?.addEventListener("abort", cancel, { once: true });
      if (options.signal?.aborted) cancel();
    });
    const report = reportFrom(reportText, child.pid, config);
    const fixture = await readBounded(join(directory, "fixture.json"), 4096).then(bytes => {
      try { return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>; } catch { return undefined; }
    }, () => undefined);
    if (report) {
      const { guardianPid, rendererPid, networkMode, guardianNetworkNamespace, resources, cleanup } = report;
      details = { guardianPid, rendererPid, networkMode, guardianNetworkNamespace, resources,
        stressReached: fixture?.stressReached === true, cleanup: { ...cleanup, workDirectoryRemoved: false } };
    }
    if (report?.failure?.code === "BLENDER_RUNTIME_CLEANUP" || (report && !report.cleanup.descendantsReaped))
      throw new BlenderRuntimeError("BLENDER_RUNTIME_CLEANUP", report?.failure?.message ?? "Could not confirm process cleanup", details);
    if (stopped) {
      // If the guardian was stopped before installing its handlers there was no renderer to clean up.
      if (report || child.signalCode === "SIGTERM")
        fail(stopped, "The Blender runtime probe was stopped", details);
    }
    if (launchError) fail("START", "Could not launch the Blender probe guardian");
    if (!report) return fail("CLEANUP", "The Blender probe returned no valid guardian cleanup report");
    if (report.failure) {
      if (report.failure.code === "BLENDER_RUNTIME_EXECUTION") {
        if (/BLENDER_RUNTIME_OFFLINE|unshare:/.test(diagnostics)) fail("OFFLINE", "Could not enforce a loopback-only Blender namespace", details);
        if (/BLENDER_RUNTIME_VERSION|unknown (argument|option).*offline-mode/i.test(diagnostics))
          fail("VERSION", "The Blender build must support the explicit offline mode", details);
      }
      throw new BlenderRuntimeError(report.failure.code, report.failure.message + "\n" + diagnostics.trim().slice(-1000), details);
    }
    if (result !== 0 || !details || !resourceEvidence(report, config))
      return fail("RESOURCE_ACCOUNTING", "Blender returned no verified bounded resource result", details);
    if (!fixture || typeof fixture.version !== "string" || !/^\d+\.\d+\.\d+$/.test(fixture.version) ||
        fixture.headless !== true || fixture.offline !== true || !Array.isArray(fixture.networkInterfaces) ||
        fixture.networkInterfaces.length !== 1 || fixture.networkInterfaces[0] !== "lo" ||
        !validNamespace(fixture.networkNamespace) || !validNamespace(report.guardianNetworkNamespace) ||
        (report.networkMode !== "created" && report.networkMode !== "inherited") ||
        (fixture.networkNamespace === report.guardianNetworkNamespace) !== (report.networkMode === "inherited") ||
        fixture.engine !== "CYCLES" || fixture.device !== "CPU" ||
        fixture.threads !== 1 || !positiveInteger(report.rendererPid) || fixture.processId !== report.rendererPid ||
        fixture.stressReached !== false)
      return fail("OUTPUT_INVALID", "Blender did not report the fixed offline CPU fixture", details);
    const evidence: BlenderExecutionEvidence = { ...details, schemaVersion: "1.0.0", version: fixture.version,
      headless: true, offline: true, networkInterfaces: ["lo"], networkNamespace: fixture.networkNamespace,
      networkMode: report.networkMode, guardianNetworkNamespace: report.guardianNetworkNamespace, rendererPid: report.rendererPid,
      engine: "CYCLES", device: "CPU", threads: 1 };
    return await consume(directory, evidence, fixture);
  } finally {
    try {
      await rm(directory, { force: true, recursive: true });
      if (details) details.cleanup.workDirectoryRemoved = true;
    } catch { fail("CLEANUP", "Could not remove the Blender probe's private working directory", details); }
  }
}

async function readPng(path: string, width: number, height: number, details: BlenderRuntimeRunDetails) {
  const png = await readBounded(path, pngLimit).catch(() =>
    fail("OUTPUT_INVALID", "Blender did not produce a bounded PNG", details));
  try {
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw Error("Unexpected PNG dimensions");
    const image = PNG.sync.read(png);
    if (image.width !== width || image.height !== height) throw Error("Unexpected PNG dimensions");
  } catch { return fail("OUTPUT_INVALID", "Blender output is not a decodable PNG at the requested dimensions", details); }
  return { png, sha256: createHash("sha256").update(png).digest("hex") };
}

/** Run one built-in CPU rendering smoke exercise, with verified no-network execution and bounded cleanup. */
export async function runBlenderRuntimeProbe(options: BlenderRuntimeOptions = {}): Promise<{ png: Uint8Array; evidence: BlenderRuntimeEvidence }> {
  return executeBlender(options, { kind: "probe" }, async (directory, details, fixture) => {
    if (fixture.width !== 96 || fixture.height !== 64)
      fail("OUTPUT_INVALID", "The Blender probe did not report its fixed dimensions", details);
    const { png, sha256 } = await readPng(join(directory, "probe.png"), 96, 64, details);
    return { png, evidence: { ...details, width: 96, height: 64, output: { sha256, sizeBytes: png.byteLength } } };
  });
}

/** Render the normalized, finite camera-study subset through the same offline guardian as the probe. */
export async function runBlenderSharedShot(input: BlenderSharedShotInput, options: BlenderRuntimeOptions = {}):
  Promise<{ frames: BlenderSharedShotFrame[]; evidence: BlenderSharedShotEvidence }> {
  if (input?.schemaVersion !== "1.0.0" || !input.model?.profile || !input.model.range ||
      !Array.isArray(input.cameraFrames) || !Array.isArray(input.model.meshes) || !Array.isArray(input.model.lights))
    return fail("CONFIG", "Use the normalized shared-shot data contract");
  const { width, height, fps } = input.model.profile;
  const { startFrame, durationFrames } = input.model.range;
  if (options.stressCpu || width !== 640 || height !== 360 || fps !== 24 ||
      !Number.isSafeInteger(startFrame) || startFrame < 0 ||
      !positiveInteger(durationFrames) || durationFrames > 48 || startFrame + durationFrames > 1_000_000 ||
      input.cameraFrames.length !== durationFrames || input.cameraFrames.some(pose =>
        !pose || !vector(pose.position) || !vector(pose.rotationRadians)) ||
      input.model.meshes.length < 1 || input.model.meshes.length > 2 || input.model.lights.length > 2)
    fail("CONFIG", "Use finite sampled poses and up to 48 frames of the 640×360, 24 fps Blender camera study");
  let manifest: string;
  try { manifest = JSON.stringify(input); } catch { return fail("CONFIG", "The normalized Blender shot is not JSON data"); }
  if (Buffer.byteLength(manifest) > 128 * 1024) fail("CONFIG", "The normalized Blender shot exceeds its manifest limit");
  const inputHash = createHash("sha256").update(manifest).digest("hex");
  return executeBlender({ cpuTimeMs: 60_000, timeoutMs: 90_000, ...options }, { kind: "shared-shot", manifest },
    async (directory, details, fixture) => {
      if (fixture.width !== width || fixture.height !== height || fixture.fps !== fps ||
          !Array.isArray(fixture.frames) || fixture.frames.length !== durationFrames ||
          fixture.frames.some((frame, index) => frame !== startFrame + index))
        fail("OUTPUT_INVALID", "Blender did not report each requested source frame in order", details);
      const frames: BlenderSharedShotFrame[] = [];
      for (let i = 0; i < durationFrames; i++) {
        if (options.signal?.aborted) fail("CANCELLED", "Blender was cancelled before frame verification", details);
        const file = "frame-" + String(i).padStart(3, "0") + ".png";
        frames.push({ frame: startFrame + i, ...await readPng(join(directory, file), width, height, details) });
      }
      return { frames, evidence: { ...details, width, height, fps, frameCount: durationFrames, inputHash } };
    });
}
