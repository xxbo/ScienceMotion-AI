# ScienceMotion AI

An extensible science-video creation framework for AI agents: discover typed tools, compose original graphics/animation, preview, revise and export. Grow to hundreds of tools without rewriting orchestration; templates remain optional accelerators.

## Current status

Watch the [30-second CPU-cache capability sample](docs/showcase/cpu-cache-30s.mp4) ([download MP4](https://raw.githubusercontent.com/xxbo/ScienceMotion-AI/main/docs/showcase/cpu-cache-30s.mp4)). It combines four scenes, text, shapes, paths, keyframes and a data-driven chart using the current public tools. Mandarin narration is added by a separate finishing script. [Reproduction, evidence and limits](docs/showcase/README.md).

Main is the delivery baseline. P1.2-A's render-worker lifecycle was delivered on `b4e5bc9fa47111ce8a8324f69b14559d25d4f1de`. [CI #44002989900](https://github.com/xxbo/ScienceMotion-AI/actions/runs/44002989900) passed 223 tests and the real-render regressions. **P1.1 engineering is delivered and human review is deferred to final acceptance. P1.2 includes worker lifecycle, concurrent jobs, combined Linux resource limits, a render performance baseline and prepared bundle reuse.**

| Stage | Implemented scope |
| --- | --- |
| P0 | Remotion, Mandarin TTS and MP4 pipeline; media polish remains open |
| P1.0 | Accepted local Project Graph, node patches/revisions, prefab/animation data and snapshots |
| P1.1-A–D | Local discovery/gateway, plugin lifecycle, execution records, content-addressed artifacts and references |
| P1.1-E | Multiple installed versions, pins/locks and guarded switching/rollback; integrated Creative Host administration and failure preservation |
| P1.1-F | Accepted trusted local creative host; CI #43783296488 passed |
| P1.1-G | Initial 2D tools and snapshot PNG/MP4 rendering; chart regressions and two-topic creation/edit/export/restart/restore automation |
| Inspection I1 | Read-only model diagnostics, declared shape/chart bounds and exact frame coverage |
| Inspection I2 | Production-browser text/element measurement without image encoding; font-ready line boxes, overflow warnings and heuristic font fallback |
| P1.1-H | Local AI-client interface, recorded interactive AI trial and separate CI replay; two-topic/plugin-switch regression; human review assigned to final acceptance |
| P1.2-A | Opt-in Linux render workers, descendant cleanup, cancellation/deadlines and application progress callbacks |
| P1.2-B1 | [Job contract and durable ledger](docs/P1.2-B1-JOB-LEDGER.md): idempotency, owned transitions, progress/receipts and interruption evidence |
| P1.2-B2 | [Host/client jobs](docs/P1.2-B2-HOST-JOBS.md): authorized background submit/get/list/cancel, input retention, bounded admission and verified durable results; opt-in protocol 1.1 |
| P1.2-B3 | [Real CLI lifecycle](docs/P1.2-B3-CLI-LIFECYCLE.md): cancellation, process/temp cleanup, verified media and explicit interrupted-host recovery without replay |
| P1.2-C1 | [Concurrent scheduling](docs/P1.2-C1-SCHEDULING.md): independent waiting/running limits, per-project round-robin, lifecycle ownership and real simultaneous workers |
| P1.2-C2 | [Job retention administration](docs/P1.2-C2-RETENTION.md) with explicit reconciliation, release, pruning and GC protection |
| P1.2-C3 | Real-worker edits during an older render, scoped GC, plugin drain and host close with a full queue. [Concurrent maintenance acceptance](docs/P1.2-C3-CONCURRENT-MAINTENANCE.md) |
| P1.2-D1 | Trusted per-job budget contract and Linux capability evidence for cgroup delegation and bounded storage. [D1 resources](docs/P1.2-D1-RESOURCE-CAPABILITY.md) |
| P1.2-D2 | Delegated cgroup v2 CPU bandwidth, cumulative CPU time and memory budgets, with typed failure and cleanup. [D2 CPU and memory](docs/P1.2-D2-CPU-MEMORY.md) |
| P1.2-D3 | Dedicated ext4 loop volumes, kernel disk exhaustion, typed failure and reclamation. [D3 temporary disk](docs/P1.2-D3-TEMPORARY-DISK.md) |
| P1.2-D4 | Combined resource limits, parallel rendering through each failure, and verified slot and volume reuse. [D4 acceptance](docs/P1.2-D4-COMBINED-RESOURCES.md) |
| P1.2-E1 | Reproducible paired performance measurements with media, layout and cancellation verification. [E1 baseline](docs/P1.2-E1-PERFORMANCE-BASELINE.md) |
| P1.2-E2 | Opt-in prepared bundle reuse with disposable workers, invalidation and isolation checks. [E2 bundle reuse](docs/P1.2-E2-BUNDLE-REUSE.md) |
| P1.3-A | Approved PNG import, placement and snapshot rendering in the host and independent workers. [P1.3 plan](docs/P1.3-PLAN.md) |
| P1.3-B | Shot move, reorder and trim, PNG clips and frame-verified MP4 cuts. [Timeline editing](docs/P1.3-PLAN.md#b--timeline-editing) |
| P1.3-C | Edit existing shapes, SVG paths and charts, with pixel checks and exact snapshot recovery. [Graphics editing](docs/P1.3-PLAN.md#c--edit-existing-2d-graphics) |
| P1.3-D | Individual keyframe edits, scene-local easing and a frame-verified shot crossfade. [Keyframes and crossfades](docs/P1.3-PLAN.md#d--keyframes-and-crossfades) |
| P1.3-E | WAV narration, timed captions and verified AAC and caption boundaries in MP4 exports. [Narration and captions](docs/P1.3-PLAN.md#e--narration-and-timed-captions) |
| P1.3-F | Read-only timeline inspection, targeted repairs and verified recovery of an eight-second narrated short. [Integrated inspection and repair](docs/P1.3-PLAN.md#f--integrated-inspection-and-repair) |

The built-in workspace plugin now includes initial scene, text, shape, transform and keyframe tools. The generic Project Graph composition is a first 2D slice; the CPU-cache Episode renderer remains separate. The [two-topic acceptance scenario](docs/P1.1-CREATIVE-LOOP.md) creates 12-second cache and water-cycle fixtures through public tools, detects/repairs seeded defects, edits text/motion and verifies export/restart/restore including original data dependencies. CI preserves six baseline/edited/restored MP4s, 18 previews, manifests and invocation evidence. These technical fixtures are silent and scripted.

Structured SVG paths and bar/line charts use the same Project Graph composition. Chart validation now covers the final SVG drawing and production-host PNG/MP4 pixels, including a targeted data edit; see [chart implementation and evidence](docs/P1.1-G-CHARTS.md). A passing data-projection test alone does not establish visible chart output.

## Next milestone

The delivered P1.1 path is:

```text
Approved content -> AI tool calls -> Project Graph -> immutable snapshot
  -> structured inspection -> targeted edit -> representative preview -> video export / restore
```

The host has 27 executable built-ins. The P1.1 two-topic scenario adds one executable test extension. The catalogue also includes one catalogue-only manifest and 300 synthetic scale entries (100 IDs × 3 versions).

P1.1 has evidence for 23 of 25 acceptance items, and the two human-review items are assigned to final acceptance. The recorded AI trial created a 12-second video through discovered tools and repaired it using a layout report. [P1.1 acceptance](docs/P1.1-ACCEPTANCE.md) · [Sample review](docs/P1.1-REVIEW.md) · [Recorded AI trial](docs/P1.1-AI-TRIAL.md) · [Revised video](docs/ai-trials/cache-hit-2026-11-17/video-final.mp4).

P1.2 and P1.3 are implemented. P1.4 validates provider-independent planning, bounded execution, targeted repair and media delivery on two approved topics. The live Codex trial has its own transcript and media. [P1.4 plan](docs/P1.4-PLAN.md).

P1.5 verifies cross-plugin composition and compares two rendering engines on a frozen workload, including shared delivery and restore. P2 starts with a pinned pendulum reference for reusable motion and later specialist rendering. [P1.5 plan](docs/P1.5-PLAN.md) · [P2 plan](docs/P2-PLAN.md).

## Development checks

Node.js 22 is used by CI.

```bash
npm install
npm run typecheck
npm test
npm run accept:catalogue-scale
npm run validate:episode
npm run validate:project
npm run validate:project-patch
npm run validate:tool-manifests
npm run validate:plugin-manifests
npm run render:storyboard
npm run inspect:snapshot-smoke
npm run inspect:layout-smoke
npm run accept:creative-loop
npm run accept:ai-trial
npm run accept:render-worker
npm run accept:render-jobs
npm run accept:render-scheduler
npm run accept:render-maintenance
npm run accept:p1-3
npm run accept:p1-4-b
npm run accept:p1-4-c
npm run --silent probe:render-resources
```

`npm run studio` and `npm run render` also generate narration and require the Python voice environment described by the repository's voice scripts and CI workflow.

`inspect:layout-smoke` requires the Remotion browser, Chinese fonts and FFmpeg for its two production PNG regressions. The `inspect.layout` tool itself returns measured JSON without encoding images or calling a visual model; see [scope and evidence](docs/P1.1-G-LAYOUT.md).

`accept:creative-loop` uses the same dependencies and writes to `out/creative-loop/`. Download CI's `creative-loop-evidence` artifact for the videos, previews and complete evidence; see [assertions and remaining gates](docs/P1.1-CREATIVE-LOOP.md).

`accept:catalogue-scale` needs no browser. It writes `out/catalogue-scale-evidence.json` with synthetic inventory, compatibility/conflict checks and machine-specific timings; CI includes it in `sciencemotion-demo`.

`host:stdio` exposes a project-bound JSON-lines process for AI clients; launch with a trusted config and explicit tool grants. `accept:ai-trial` validates the retained original trial and replays it through the CLI in a fresh workspace, writing separate media/evidence to `out/ai-trial/`. CI uploads `ai-trial-replay-evidence`. See [protocol, provenance and limitations](docs/P1.1-AI-TRIAL.md).

`accept:render-worker` runs the same CLI replay with `renderWorker: {}` in trusted launch configuration, then cancels a real video after frame progress, verifies Chromium/FFmpeg cleanup and absence of a cancelled Artifact, and renders a new preview. It requires Linux and Python 3 in addition to renderer dependencies. CI uploads `out/ai-trial-worker/` as `render-worker-evidence`. The default host remains in process; enable workers explicitly.

`render:job-smoke` verifies [B2's background host API](docs/P1.2-B2-HOST-JOBS.md) with an actual PNG/MP4, byte receipts and result queries after reopen. CI uploads `out/job-host-*` in `sciencemotion-demo`. Select `protocolVersion: "1.1.0"` in trusted local launch configuration to use `jobs.submit/get/list/cancel`; existing 1.0 clients remain unchanged. Keep the connection open while jobs run: EOF/close cancels and drains them. `accept:render-jobs` verifies this protocol through real worker cancellation, process/temp cleanup, PNG/MP4 output and explicit interrupted-host recovery without replay. CI uploads `out/render-job-cli/` as `render-job-cli-evidence`; see [B3 scope and recovery boundaries](docs/P1.2-B3-CLI-LIFECYCLE.md).

`accept:render-scheduler` verifies two actual concurrent worker/Chromium trees, bounded waiting capacity, two MP4s and a PNG, cleanup and exact reopened results. CI uploads `out/render-job-scheduler/` as `render-scheduler-evidence`. Configure `renderJobs.maxConcurrentJobs` and `maxQueuedJobs` independently, and give the selected worker sufficient capacity. [C1 configuration and scope](docs/P1.2-C1-SCHEDULING.md).

`host.maintenance.renderJobs` lets a trusted application inspect job retention, reconcile an interrupted or uncertain outcome, release job-owned output references and prune a released record. The real `render:job-smoke` verifies targeted output GC and checks the pruned identity after reopening. [C2 API and evidence](docs/P1.2-C2-RETENTION.md).

`accept:render-maintenance` verifies an edited snapshot and an unchanged in-flight render, GC before and after release, plugin switching and host close with a full queue. CI saves the decoded-pixel and restart evidence with the three rendered files in `render-maintenance-evidence`. [C3 scenario and evidence](docs/P1.2-C3-CONCURRENT-MAINTENANCE.md).

`probe:render-resources` reports Linux controller availability and can verify temporary filesystem capacity on a disposable file-backed loop volume. Set `renderWorker.cgroupParent` and `renderWorker.resourceBudget` to enforce CPU and memory budgets on the delegated Linux runtime. CI verifies throttling, OOM, cleanup and a real budgeted MP4. [D1 capability probe](docs/P1.2-D1-RESOURCE-CAPABILITY.md) · [D2 configuration and evidence](docs/P1.2-D2-CPU-MEMORY.md).

Set `renderWorker.temporaryVolumes` and `renderWorker.resourceBudget.temporaryBytes` to give each job a dedicated temporary filesystem. CI verifies kernel `ENOSPC`, durable failure, capacity reclamation and a production render on the same volume. [D3 configuration and evidence](docs/P1.2-D3-TEMPORARY-DISK.md).

The combined acceptance enables all resource budgets in the same host, verifies CPU, memory and disk failures in separate rounds, and checks a parallel video and a queued preview after each failure. [D4 combined acceptance](docs/P1.2-D4-COMBINED-RESOURCES.md).

`npm run bench:render` compares isolated in-process and worker runs over the same snapshot. It writes raw timings and a summary under `out/render-performance/`. [E1 reproduction and metrics](docs/P1.2-E1-PERFORMANCE-BASELINE.md).

`npm run bench:render -- --compare bundle` compares worker requests with and without a prepared bundle and includes build time in the sample totals. [E2 preparation and metrics](docs/P1.2-E2-BUNDLE-REUSE.md).

`npm run accept:p1-3` creates, inspects, repairs, exports and recovers a short through the public tools. CI publishes the videos, previews, inspection reports and execution trace as `integrated-creative-evidence`. [P1.3-F verification](docs/P1.3-PLAN.md#f--integrated-inspection-and-repair).

`npm run accept:p1-4-b` runs local planning against the Creative Host, saves and reopens a draft and reconciles a deliberately lost response against the execution ledger. CI publishes the run traces, draft and ledger entries as `creative-run-evidence`. [P1.4-B verification](docs/P1.4-PLAN.md#b--bounded-execution).

`npm run accept:p1-4-c` uses a local adapter to repair model, browser layout and timeline findings and verify the saved result on the same coverage. CI publishes the accepted and rejected runs and reopened snapshots as `creative-repair-evidence`. [P1.4-C verification](docs/P1.4-PLAN.md#c--inspection-and-repair).

`npm run accept:p1-4-d` selects representative frames from the approved snapshot, verifies the PNGs and narrated MP4, and compares decoded pixels and audio after reopening and restore. CI publishes both deliveries, their receipts and frame-scoped observations as `creative-delivery-evidence`. [P1.4-D verification](docs/P1.4-PLAN.md#d--preview-and-delivery-checks).

`npm run accept:p1-4-e` uses the same planning, repair and delivery path for two approved topics and verifies a bounded regression and restored media. CI publishes `creative-acceptance-evidence`. The recorded Codex trial is retained in the repository. [P1.4-E verification and live trial](docs/P1.4-PLAN.md#e--end-to-end-acceptance).

`npm run bench:p1-5-a` measures first and repeat Remotion previews and exports on a frozen water-motion snapshot. The paired CI benchmark reruns the same workload. [P1.5-A benchmark](docs/P1.5-PLAN.md#a--interfaces-and-baseline).

`npm run accept:p1-5-b` follows the PNG import, fit and patch handoffs in a real planning run. It rejects a stale artifact binding, restores the retained composition and verifies a fresh edit after reopening. CI publishes `cross-plugin-composition-evidence`. [P1.5-B acceptance](docs/P1.5-PLAN.md#b--cross-plugin-composition).

Creative Host can opt into `SvgFfmpegProjectGraphRenderer` for a single shot of flat, opaque 2D shapes. Remotion remains the default. `npm run accept:p1-5-c` verifies a PNG preview and silent H.264 MP4 from the shared snapshot and checks that unsupported content publishes no artifact. CI publishes `svg-ffmpeg-renderer-evidence`. [P1.5-C setup and scope](docs/P1.5-PLAN.md#c--second-engine).

`npm run bench:p1-5-d` compares both engines on that snapshot in paired runs. `npm run accept:p1-5-d` switches engines in one retained workspace and verifies delivery and recovery using the same Host workflow. CI publishes `render-engine-comparison` and `engine-delivery-evidence`. [P1.5-D measurement and recovery](docs/P1.5-PLAN.md#d--performance-and-integration).

`npm run accept:p2-1-a` renders the pinned pendulum snapshot with Remotion. It verifies three preview poses and the arc, hold and direction checks in the six-second export. CI publishes `pendulum-reference-evidence`. [P2.1-A specification](docs/P2-PLAN.md#a--pendulum-reference).

`npm run accept:p2-1-b` uses a separate path-following snapshot and verifies it against the same frozen pendulum workload. CI publishes `pendulum-path-following-evidence`. [P2.1-B scope and checks](docs/P2-PLAN.md#b--path-following).

`animation.path.bind` and `animation.path.edit` expose revisioned path and timing authoring. `npm run accept:p2-1-c` verifies three Remotion previews on the pendulum canvas and proves rejected edits leave the prior revision intact. CI publishes `pendulum-motion-edit-evidence`. [P2.1-C tool inputs and checks](docs/P2-PLAN.md#c--editable-motion).

`npm run accept:p2-1-d` authors a new six-second pendulum through public tools, edits the swing and delivers the original, edited and restored snapshots. It verifies all 360 decoded poses and exact recovery after host reopen. CI publishes `pendulum-delivery-evidence`. [P2.1-D delivery and restore](docs/P2-PLAN.md#d--delivery-and-restore).

`npm run accept:p2-2-a` checks the first static Three.js input subset on the canonical Project Graph and reports exactly why unsupported scenes or requests are rejected. CI publishes `three-static-contract-evidence`. This step does not render or change the default engine. [P2.2-A static scene contract](docs/P2-PLAN.md#a--static-scene-contract).

`npm run accept:p2-2-b` uses an opt-in `ThreeJsProjectGraphRenderer` with software WebGL2 and FFmpeg to render the pinned scene. It validates a PNG and the pixels in all 48 frames of a silent H.264 video. CI publishes `three-static-shot-evidence`. Remotion remains the default. [P2.2-B static shot](docs/P2-PLAN.md#b--static-shot).

`npm run accept:p2-2-c` authors scene-local camera position and rotation keys on a new snapshot of the same scene. It verifies three PNGs and every decoded frame of a trimmed 42-frame H.264 video against independently projected bounds. CI publishes `three-camera-motion-evidence`. [P2.2-C camera keys](docs/P2-PLAN.md#c--camera-keys).

`npm run accept:p2-2-d` uses the same opt-in Three.js adapter to deliver the original, edited and restored camera move. It verifies snapshot-bound receipts and requires the restored PNG and video pixels to match the original after reopening Creative Host. CI publishes `three-host-delivery-evidence`. [P2.2-D Host delivery and restore](docs/P2-PLAN.md#d--host-delivery-and-restore).

`npm run accept:p2-3-a` validates the renderer-neutral SI model for an ideal pendulum and checks ten analytic checkpoints across two rod lengths. It distinguishes the nonlinear period from the small-angle approximation. CI publishes `pendulum-physics-contract-evidence`. No trajectory or video is produced in this step. [P2.3-A physical model](docs/P2-PLAN.md#a--physical-model).

`npm run accept:p2-3-b` integrates both SI pendulum cases and retains 961 samples per case. It measures periods from the solved motion and verifies checkpoint accuracy, energy drift and snapshot-bound artifact recovery. CI publishes `pendulum-trajectory-evidence`. [P2.3-B retained trajectory](docs/P2-PLAN.md#b--retained-trajectory).

`npm run accept:p2-3-c` replays one retained numeric trajectory with Remotion and Three.js. Both jobs bind the same snapshot and clock, and acceptance compares every decoded frame of the trimmed exports to its physical pose. CI publishes `pendulum-replay-evidence`. [P2.3-C shared samples](docs/P2-PLAN.md#c--shared-2d-and-3d-samples).

`npm run accept:p2-3-d` makes a standalone Manim mathematics shot from the same retained data and clock. It checks the five physical phases and all 89 decoded chart-marker positions. CI publishes `pendulum-math-evidence`. [P2.3-D setup and evidence](docs/P2-PLAN.md#d--mathematics-shot).

`npm run accept:p2-3-e` renders all three views, then compares five events and one cycle from their decoded pixels. `npm run verify:p2-3-e` re-checks the retained deliveries from the same checkout without re-rendering. CI publishes `pendulum-alignment-evidence`. [P2.3-E time alignment](docs/P2-PLAN.md#e--time-alignment).

`npm run accept:p2-4-a` captures two source-bound shot segments with their original verified MP4s. It reopens storage after releasing the upstream ownership and checks exact recovery. CI publishes `retained-shot-segment-evidence`. [P2.4-A contract and recovery](docs/P2-PLAN.md#a--retained-shot-segments).

`npm run accept:p2-4-b` appends the two retained MP4s without re-encoding and verifies all 178 decoded frames and the engine switch. CI publishes `two-engine-cut-evidence`. [P2.4-B time map and cut](docs/P2-PLAN.md#b--two-engine-cut).

`npm run accept:p2-4-c` losslessly trims both retained clips and reverses their order in a separate edit, verifying all 71 output frames. CI publishes `two-engine-edit-evidence`. [P2.4-C trim and frame mapping](docs/P2-PLAN.md#c--trim-and-reorder).

`npm run accept:p2-4-d` admits the actual Manim clip, then verifies a 107-frame edit from all three engines and recovers it byte for byte after reopening without its sources. CI publishes `three-engine-edit-evidence`. [P2.4-D standalone admission and recovery](docs/P2-PLAN.md#d--manim-and-recovery).

`npm run accept:p2-5-a` probes the opt-in, offline Blender runtime with a real Cycles CPU frame, resource failures and recovery. CI pins Blender 4.3.2 and publishes `blender-runtime-evidence`. [P2.5-A setup and scope](docs/P2-PLAN.md#a--bounded-headless-runtime).

`npm run accept:p2-5-b` compares real Blender and Three.js deliveries of the same approved camera shot, including three paired previews and all 42 decoded frames. CI publishes `blender-shared-shot-evidence`. [P2.5-B shared 3D shot](docs/P2-PLAN.md#b--shared-3d-shot).

`npm run accept:p2-5-c` uses B's artifacts from the same checkout to verify an optional Blender replacement. It checks the original and alternate edits frame by frame and reopens both by content ID without rerendering. CI publishes `blender-shot-replacement-evidence`. [P2.5-C optional replacement](docs/P2-PLAN.md#c--optional-replacement-and-recovery).

`npm run accept:p2-6-a` verifies independent background WAV placement, edits and snapshot recovery alongside narration and captions. CI publishes `background-audio-evidence`. [P2.6-A background audio](docs/P2-PLAN.md#a--background-audio-track).

`npm run accept:p2-6-b` verifies that Remotion mixes retained narration and background WAVs into the export and lowers the background during narration placements. CI publishes `audio-mix-evidence` with media and decoded level checks. [P2.6-B mix and duck](docs/P2-PLAN.md#b--mix-and-duck).

`npm run accept:p2-6-c` measures source trim and audio placement against decoded video frames and captions in full and cropped MP4s. CI publishes `decoded-audio-timing-evidence`. [P2.6-C decoded audio timing](docs/P2-PLAN.md#c--decoded-audio-timing).

`npm run accept:p2-6-d` assembles a complete narrated short and delivers a visual-only revision from a second snapshot. The acceptance verifies that the audio layout and decoded mix survive the edit. CI publishes `complete-short-revision-evidence`. [P2.6-D assemble and revise](docs/P2-PLAN.md#d--assemble-and-revise).

`npm run accept:p2-6-e` verifies that a missing retained soundtrack produces a typed failure without publishing an export. After restoring the original bytes and reopening the isolated workspace, an explicitly restored snapshot delivers the same decoded picture and stereo audio. CI publishes `complete-short-recovery-evidence`. This closes P2 engineering. Human presentation review remains separate. [P2.6-E failure and recovery](docs/P2-PLAN.md#e--failure-and-recovery) · [Human acceptance](docs/PLAN.md#final-human-acceptance-workstream).

`npm run accept:p3-1-a` verifies an offline CPU-cache editorial baseline using the existing Episode contract. It traces two source-backed claims to narration and visuals, and checks that a separate illustrative claim is not presented as a factual result. It does not call providers or change production schemas. CI publishes `editorial-contract-baseline-evidence`. [P3.1-A contract inventory and offline fixture](docs/P3-PLAN.md#a--contract-inventory-and-offline-fixture).

`npm run accept:p3-1-b` verifies a versioned, opt-in evidence companion against an unchanged Episode and its source bytes. It checks exact quotes or scalar JSON locators, distinguishes factual claims from illustrations, and verifies explicit review records against claim and evidence changes. CI publishes `editorial-evidence-contract-evidence`. Validation does not approve claims or fetch sources. [P3.1-B source and claim evidence](docs/P3-PLAN.md#b--source-and-claim-evidence).

`npm run accept:p3-1-c` checks a trusted, version-pinned provider adapter with offline fixtures. It verifies byte and call limits, timeout and cancellation, suppression of late results, and receipts that contain metadata instead of payloads or raw errors. CI publishes `provider-ingress-evidence`. This step adds no live provider or rendering dependency. [P3.1-C minimum provider ingress](docs/P3-PLAN.md#c--minimum-provider-ingress).

`npm run accept:p3-1-d` verifies local replay of stored provider receipts against a pinned adapter identity and exact request bytes. Replay of a recorded success requires separately retained result bytes. The acceptance verifies that unsuccessful outcomes leave prior approvals intact. CI publishes `provider-replay-evidence`. Replay never dispatches a provider or publishes content. [P3.1-D compatibility and failure replay](docs/P3-PLAN.md#d--compatibility-and-failure-replay).

`npm run validate:reference-intake -- path/to/references.json` checks a standalone, manually supplied source list and reports invalid or duplicate IDs with their JSON paths. References and page or section hints are not verified citations. The validator does not open or fetch referenced sources, create claims or approve material. `npm run accept:p3-2-a` exercises the intake offline. CI publishes `reference-intake-evidence`. [P3.2-A reference intake](docs/P3-PLAN.md#a--reference-intake).

`npm run accept:p3-2-b` exercises one bounded public GitHub retrieval adapter with a deterministic HTTP test double. It checks a commit-pinned Markdown source and captures its verified blob identity, immutable permalink and exact section excerpt. CI publishes `github-research-evidence`. This is source capture, not verification of a claim or approval to use the source. [P3.2-B one research adapter](docs/P3-PLAN.md#b--one-research-adapter).

`npm run accept:p3-2-c` checks an opt-in claim review against verified source captures and citations. It reports evidence coverage separately from recorded editorial decisions and traces the claim through existing narration, shot and caption links. CI publishes `claim-review-evidence`. The verifier does not decide scientific truth or authorize a project edit. [P3.2-C claim links and review](docs/P3-PLAN.md#c--claim-links-and-review).

`npm run accept:p3-2-d` checks missing evidence, an unsupported claim and a synthetic source correction. It compares two independently verified revisions to report affected narration, shots and captions, identify stale decisions and confirm unrelated approvals that remain identical. The comparison does not update a project or carry approvals forward. CI publishes `claim-review-update-evidence`. [P3.2-D negative and update evidence](docs/P3-PLAN.md#d--negative-and-update-evidence).

`npm run accept:p3-3-a` exercises one opt-in OpenAI Responses API planner with an offline HTTP test double. The caller pins a model and chooses the brief to send. The existing planner validates any proposed tool against the current discovery results and input schema. Nothing is executed automatically. CI publishes `openai-planner-evidence` without a live OpenAI call. [P3.3-A one LLM adapter](docs/P3-PLAN.md#a--one-llm-adapter).

`npm run accept:p3-3-b` checks structured narration and shot drafts from a caller-selected set of verified, approved claims. The draft keeps factual claims separate from disclosed illustrations and is locally bound to the verified claims and Episode revision. This checks structure and links, not the factual accuracy of generated text or approval to apply it. CI runs offline and publishes `source-linked-draft-evidence`. [P3.3-B source-linked drafts](docs/P3-PLAN.md#b--source-linked-drafts).

## Design and documentation

Content generation and rendering remain independent. Creative tools share the canonical Project Graph; renderers interpret approved data without rewriting meaning. Track executable tools, catalogue entries and visually verified outputs separately.

Read [Platform Vision](docs/PLATFORM_VISION.md), [Architecture](docs/ARCHITECTURE.md), and [P1.1-E implementation notes](docs/P1.1-E.md). The Project Graph now has an initial generic Remotion 2D composition and executable scene/text/shape/transform/animation tools. The CPU-cache Episode renderer remains a separate regression composition.
