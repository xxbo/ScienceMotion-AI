import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { CreativeAssetImport } from "../../src/contracts/creative-host";
import type { CaptionCue, Clip, ComponentKind, Keyframe, ProjectDocument, SceneNode } from "../../src/contracts/project";
import type { ProjectPatchDocument, ProjectPatchOperation, ProjectPatchResult, TimelinePatchOperation } from "../../src/contracts/project-patch";

export const shortProjectId = "cpu-cache-complete-short";
export const shortProfile = { width: 640, height: 360, fps: 15, durationFrames: 330 } as const;
export const shortScenes = [
  { id: "cache-intro", name: "算得快，也要等数据", startFrame: 0, endFrame: 90, background: [15, 27, 44] },
  { id: "cache-routes", name: "命中和未命中", startFrame: 90, endFrame: 210, background: [19, 37, 54] },
  { id: "cache-locality", name: "时间和空间局部性", startFrame: 210, endFrame: 330, background: [30, 32, 56] },
] as const;
export const shortVisualWitness = { x: 6, y: 6 } as const;
export const shortCaptionRegion = { x: 0, y: 244, width: 640, height: 116 } as const;

// Cue boundaries bracket the voice-only spans in docs/showcase/evidence.json, not word timings.
export const shortCaptions = [
  { id: "voice-cue-intro", startFrame: 3, durationFrames: 81,
    text: "CPU 算得快，却常常要等数据。\n缓存，把常用数据放得更近。" },
  { id: "voice-cue-routes", startFrame: 93, durationFrames: 111,
    text: "数据在缓存里，就是命中，沿近路返回。\n找不到，就要继续向下查找，必要时访问内存。" },
  { id: "voice-cue-locality", startFrame: 213, durationFrames: 103,
    text: "缓存有效，靠的是局部性：刚用过的数据可能再用，\n相邻的数据也常被连续访问。" },
] as const satisfies readonly CaptionCue[];

export const shortAudio = {
  narration: { sourceId: "cache-narration", assetId: "mandarin-voice", filename: "narration.wav", sampleRate: 32000, gain: 0.86,
    attribution: "ScienceMotion AI CPU cache showcase (Mandarin Edge TTS)" },
  background: { sourceId: "cache-background", assetId: "locality-score", filename: "background.wav", sampleRate: 24000, gain: 0.54,
    attribution: "Original procedural score for the ScienceMotion AI CPU cache short" },
} as const;

export const shortClips: readonly { role: "narration" | "background"; trackId: string; clip: Clip }[] = [
  ...shortCaptions.map(({ id, startFrame, durationFrames }) => ({ role: "narration" as const, trackId: "voice-track",
    clip: { id: id.replace("cue", "clip"), assetId: shortAudio.narration.assetId, startFrame, durationFrames,
      inFrame: startFrame, gain: shortAudio.narration.gain } })),
  { role: "background", trackId: "score-track", clip: { id: "score-bed", assetId: shortAudio.background.assetId, startFrame: 0,
    durationFrames: shortProfile.durationFrames, inFrame: 0, gain: shortAudio.background.gain } },
];

export const shortRevision = { sceneId: "cache-routes", nodeId: "cache-routes-hit-explanation",
  previousText: "命中路径　沿近路返回", revisedText: "命中路径　不访问主存", region: { x: 55, y: 137, width: 300, height: 36 } } as const;
export const shortToolIds = ["project.create", "project.scene.create", "project.patch.apply", "project.inspect", "assets.import", "timeline.edit"] as const;

const sourceSha256 = "476fe0a55d78b17507a7d6626008195ebe329614aa6879a091ed8861bba9dc60";
const voiceSource = "docs/showcase/cpu-cache-30s.mp4";
const run = promisify(execFile);
const seconds = shortProfile.durationFrames / shortProfile.fps;
const tau = 2 * Math.PI;

function scoreWav() {
  const rate = shortAudio.background.sampleRate, samples = seconds * rate;
  const bytes = Buffer.alloc(44 + samples * 4);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 4, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(samples * 4, 40);
  // A quiet C–Am–F–G progression. Independent pan directions keep the center clear for speech.
  const chords = [[130.81, 164.81, 196], [110, 130.81, 164.81], [87.31, 130.81, 174.61], [98, 146.83, 196]];
  const smooth = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, x)));
  for (let i = 0; i < samples; i++) {
    const time = i / rate, bar = Math.floor(time / 2.75), inBar = time % 2.75;
    const fade = smooth(time / .25) * smooth((seconds - time) / .62);
    const blend = smooth(inBar / .45), previous = chords[(bar + chords.length - 1) % chords.length], chord = chords[bar % chords.length];
    const beat = Math.floor(time / .6875), inBeat = time % .6875;
    const note = chord[[0, 1, 2, 1][beat % 4]] * (beat % 4 === 2 ? 4 : 2);
    const bell = .034 * smooth(inBeat / .024) * Math.exp(-inBeat * 7) * smooth((.6875 - inBeat) / .06) *
      (Math.sin(tau * note * inBeat) + .19 * Math.sin(tau * 2 * note * inBeat));
    for (let channel = 0; channel < 2; channel++) {
      let pad = 0;
      for (let tone = 0; tone < chord.length; tone++) {
        const stereo = (tone + channel) % 2 === 0 ? 1 : .46;
        const phase = channel === 0 ? -.16 : .16;
        pad += .024 * stereo * ((1 - blend) * Math.sin(tau * previous[tone] * time + phase) +
          blend * Math.sin(tau * chord[tone] * time + phase));
      }
      const sound = fade * (pad + bell * ((beat + channel) % 2 === 0 ? 1 : .34));
      bytes.writeInt16LE(Math.round(32767 * sound), 44 + (i * 2 + channel) * 2);
    }
  }
  return bytes;
}

/** Reuse the committed voice-only mix offline. New audio-provider calls are not part of this acceptance. */
export async function createShortSources(directory: string): Promise<CreativeAssetImport[]> {
  const voice = resolve(voiceSource);
  assert.equal(createHash("sha256").update(await readFile(voice)).digest("hex"), sourceSha256, "Published narration source changed");
  const narration = join(directory, shortAudio.narration.filename), background = join(directory, shortAudio.background.filename);
  await Promise.all([
    run("ffmpeg", ["-v", "error", "-xerror", "-nostdin", "-threads", "1", "-protocol_whitelist", "file,pipe", "-i", voice,
      "-map", "0:a:0", "-t", String(seconds), "-ac", "1", "-ar", String(shortAudio.narration.sampleRate), "-c:a", "pcm_s16le", "-y", narration],
    { timeout: 20000, maxBuffer: 8192 }),
    writeFile(background, scoreWav()),
  ]);
  return [
    { projectId: shortProjectId, sourceId: shortAudio.narration.sourceId, path: narration, mediaType: "audio/wav", attribution: shortAudio.narration.attribution },
    { projectId: shortProjectId, sourceId: shortAudio.background.sourceId, path: background, mediaType: "audio/wav", attribution: shortAudio.background.attribution },
  ];
}

type Invoke = <T>(toolId: string, input: unknown) => Promise<T>;
type RevisionResult = { revisionId: string };
type Position = [number, number, number];
const ink = "#e9f5ff", muted = "#aac5d9", mint = "#5ce7cc", gold = "#ffc179", lavender = "#d1c5ff";
const font = "Noto Sans CJK SC, sans-serif";

function design() {
  const patches: ProjectPatchOperation[] = [];
  let sceneId: string;
  const transform = (x: number, y: number): SceneNode["transform"] => ({ position: [x, y, 0], rotation: [0, 0, 0], scale: [1, 1, 1] });
  const add = (nodeId: string, type: SceneNode["type"], x: number, y: number, kind: ComponentKind, data: Record<string, unknown>) => {
    const id = `${sceneId}-${nodeId}`;
    patches.push({ op: "add-node", sceneId, node: { id, name: id, type, transform: transform(x, y), components: [{ kind, data }] } });
    return id;
  };
  const rect = (id: string, x: number, y: number, width: number, height: number, fill: string, radius = 0) =>
    add(id, "shape", x, y, "geometry", { primitive: "rect", width, height, fill, radius, stroke: "transparent", strokeWidth: 0 });
  const circle = (id: string, x: number, y: number, size: number, fill: string) =>
    add(id, "shape", x, y, "geometry", { primitive: "circle", width: size, height: size, fill, stroke: "transparent", strokeWidth: 0 });
  const text = (id: string, value: string, x: number, y: number, width: number, size: number, color = ink, weight = 600,
    textAlign: "left" | "right" | "center" = "left") => add(id, "text", x, y, "text", { text: value, width, height: Math.ceil(size * 1.30),
    fontFamily: font, textAlign, fontSize: size, fontWeight: weight, color });
  const motion = (id: string, coordinates: readonly (readonly [frame: number, x: number, y: number])[]) => {
    const keyframes: Keyframe<Position>[] = coordinates.map(([frame, x, y]) => ({ frame, value: [x, y, 0], interpolation: "linear" }));
    patches.push({ op: "put-animation-track", track: { id: id + "-motion", targetNodeId: id, targetProperty: "transform.position", keyframes } });
  };
  const setup = (index: number, kicker: string, accent: string) => {
    const scene = shortScenes[index];
    sceneId = scene.id;
    rect("background", 0, 0, shortProfile.width, shortProfile.height, "#" + scene.background.map(c => c.toString(16).padStart(2, "0")).join(""));
    text("kicker", `0${index + 1}  /  ${kicker}`, 42, 24, 280, 15, accent, 700);
    text("series", "SCIENCE MOTION", 437, 25, 161, 13, muted, 700, "right");
    rect("top-rule", 42, 47, 556, 1, "#3e576b");
  };

  setup(0, "问题", mint);
  text("title", "CPU 为什么需要缓存？", 42, 61, 556, 39, ink, 800);
  text("dek", "算得快，也得等数据送到。", 44, 120, 550, 22, muted);
  rect("bus", 112, 199, 414, 3, "#4b6577", 1);
  for (const [id, label, x, color] of [
    ["cpu", "CPU", 43, "#233b51"], ["cache", "缓存", 231, "#1d5252"], ["ram", "主存", 419, "#233b51"],
  ] as const) {
    rect(id, x, 166, 176, 68, color, 9);
    text(id + "-label", label, x + 8, 180, 160, 25, id === "cache" ? mint : ink, 800, "center");
  }
  const introPacket = circle("packet", 500, 218, 8, gold);
  motion(introPacket, [[0, 500, 218], [14, 500, 218], [49, 127, 218], [64, 127, 218], [82, 318, 218]]);

  setup(1, "路径", mint);
  text("title", "命中和未命中", 42, 61, 556, 39, ink, 800);
  text("legend", "简化路径示意", 437, 110, 161, 15, muted, 500, "right");
  rect("hit-card", 43, 131, 555, 42, "#20474c", 8);
  rect("miss-card", 43, 183, 555, 42, "#473a3e", 8);
  text("hit-explanation", shortRevision.previousText, 60, 139, 290, 20, mint, 700);
  text("miss-explanation", "未命中　继续向下查找", 60, 191, 290, 20, gold, 700);
  for (const [id, y, color, dx] of [["near", 151, mint, 86], ["far", 203, gold, 166]] as const) {
    rect(id + "-line", 398, y - 1, dx, 2, "#8297a5", 1);
    circle(id + "-start", 394, y - 4, 8, "#a9bdca");
    circle(id + "-end", 394 + dx, y - 4, 8, color);
    const packet = circle(id + "-packet", 394, y - 4, 8, color);
    motion(packet, id === "near" ? [[0, 394, y - 4], [10, 394, y - 4], [36, 394 + dx, y - 4], [119, 394 + dx, y - 4]]
      : [[0, 394, y - 4], [60, 394, y - 4], [105, 394 + dx, y - 4], [119, 394 + dx, y - 4]]);
  }

  setup(2, "原理", lavender);
  text("title", "为什么缓存有效？", 42, 61, 556, 39, ink, 800);
  text("dek", "关键是局部性。", 43, 116, 540, 21, lavender, 600);
  rect("time-card", 43, 154, 271, 80, "#303b59", 8);
  rect("space-card", 328, 154, 270, 80, "#383658", 8);
  text("time-label", "时间　刚用过，可能再用", 54, 165, 248, 17, mint, 700);
  text("space-label", "空间　相邻，常被一起访问", 339, 165, 248, 17, lavender, 700);
  for (let i = 0; i < 5; i++) {
    rect(`item-time-${i}`, 57 + 46 * i, 199, 37, 20, "#435779", 4);
    rect(`item-space-${i}`, 342 + 46 * i, 199, 37, 20, "#514a74", 4);
  }
  const timeGlow = rect("item-time-repeat", 103, 199, 37, 20, mint, 4);
  const spaceGlow = rect("item-space-next", 342, 199, 37, 20, lavender, 4);
  patches.push({ op: "put-animation-track", track: { id: "cache-time-highlight", targetNodeId: timeGlow, targetProperty: "opacity",
    keyframes: [{ frame: 0, value: .25 }, { frame: 19, value: .25 }, { frame: 24, value: 1 }, { frame: 38, value: 1 },
      { frame: 43, value: .25 }, { frame: 60, value: .25 }, { frame: 67, value: 1 }] } });
  motion(spaceGlow, [[0, 342, 199], [63, 342, 199], [71, 388, 199], [78, 388, 199], [87, 434, 199], [98, 434, 199], [107, 480, 199], [119, 480, 199]]);
  return patches;
}

/** Assemble the complete episode through public Host creative operations only. */
export async function buildCompleteShort(invoke: Invoke): Promise<RevisionResult> {
  let state = await invoke<RevisionResult>("project.create", { ...shortProfile, name: "CPU 为什么需要缓存？", episodeId: shortProjectId });
  for (const scene of shortScenes) state = await invoke<RevisionResult>("project.scene.create", { sceneId: scene.id, name: scene.name,
    startFrame: scene.startFrame, durationFrames: scene.endFrame - scene.startFrame });
  const graph: ProjectPatchDocument = { schemaVersion: "1.3.0", projectId: shortProjectId, baseRevisionId: state.revisionId, patches: design() };
  await invoke<ProjectPatchResult>("project.patch.apply", graph);
  const audio = Object.values(shortAudio);
  for (const { sourceId, assetId } of audio) state = await invoke<RevisionResult>("assets.import", { sourceId, assetId, mediaType: "audio/wav" });
  const edits: TimelinePatchOperation[] = shortClips.map(({ role, trackId, clip }) => ({ op: "place-clip", trackId, clip, audioRole: role }));
  for (const { id, ...caption } of shortCaptions) edits.push({ op: "set-caption", captionId: id, caption });
  return invoke<RevisionResult>("timeline.edit", { baseRevisionId: state.revisionId, edits });
}

/** Refine the simplified hit explanation in place. No audio, caption or edit timing is changed. */
export async function reviseCompleteShort(invoke: Invoke, revisionId: string): Promise<RevisionResult> {
  const doc = await invoke<ProjectDocument>("project.inspect", {});
  assert.equal(doc.revisions.at(-1)?.id, revisionId);
  const node = doc.nodes.find(candidate => candidate.id === shortRevision.nodeId);
  assert.ok(node);
  const text = node.components.find(component => component.kind === "text");
  assert.equal(text?.data.text, shortRevision.previousText);
  const patch: ProjectPatchDocument = { schemaVersion: "1.3.0", projectId: shortProjectId, baseRevisionId: revisionId, patches: [
    { op: "update-node", nodeId: node.id, changes: { components: node.components.map(c => c === text ? {
      ...c, data: { ...c.data, text: shortRevision.revisedText },
    } : c) } },
  ] };
  const result = await invoke<ProjectPatchResult>("project.patch.apply", patch);
  assert.deepEqual(result.changedNodeIds, [node.id]);
  return { revisionId: result.revisionId };
}
