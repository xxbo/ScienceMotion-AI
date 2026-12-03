# P3 — Research, providers and provenance

Last updated 2026-12-03

P3 adds the upstream path from a research brief to an approved, source-linked short. P2 already covers rendering, timed narration, mixing, delivery and restoration. Reuse those paths and keep the Project Graph as the only editable rendering model. Provider outputs are proposals or input artifacts, not authority to edit a project. Renderers still consume approved snapshots and retained bytes without calling a research, language, voice or media service. [Later roadmap](PLAN.md#later-roadmap) · [Platform boundaries](PLATFORM_VISION.md#non-negotiable-boundaries) · [P2 delivery](P2-PLAN.md#p26--audio-and-final-delivery).

| Milestone | Planned increments |
| --- | --- |
| P3.1 — Data contracts and provider foundation | A inventory and offline fixture, B source and claim evidence, C minimum provider ingress, D compatibility and failure replay |
| P3.2 — Research and evidence review | A reference intake, B one research adapter, C claim links and review, D negative and update evidence |
| P3.3 — LLM script and shot proposals | A one LLM adapter, B source-linked drafts, C validation and approved handoff, D live trial and replay |
| P3.4 — Segment TTS | A segment and voice contract, B one TTS adapter, C timed placement and selective regeneration, D failure and restoration |
| P3.5 — Media rights and provenance | A evidence and rights policy, B one media adapter, C approved import and attribution, D rejection and recovery |
| P3.6 — End-to-end delivery | A one complete brief, B a second topic, C targeted revision and recovery, D release evidence |

Start with the fixture and existing interfaces. Research establishes what material may be offered to the LLM. The TTS and media adapters can be built independently once their input and approval boundaries are known. Integrate one adapter per capability before adding choices. Keep new provider tests deterministic and offline in normal CI. Record any separately configured live trial as live evidence, without treating provider nondeterminism or credential availability as a CI guarantee. Remote workers, remote storage, batch delivery, platform metrics and Studio UI remain P4. Human presentation review remains the separate [final acceptance workstream](PLAN.md#final-human-acceptance-workstream).

## P3.1 — Data contracts and provider foundation

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — Contract inventory and offline fixture | Implemented | Map the existing boundaries and verify the source-to-claim-to-narration links of a pinned CPU-cache Episode fixture with no provider |
| B — Source and claim evidence | Implemented | Validate an opt-in companion with captured source bytes, exact quote or scalar data locators, and explicit, claim-bound review state. Keep factual claims distinct from illustrations |
| C — Minimum provider ingress | Implemented | Trusted configuration pins one adapter and limits bytes, attempts, live calls and per-call waiting time. Offline adapters verify explicit outcomes and metadata-only receipts, including results returned after cancellation or timeout |
| D — Compatibility and failure replay | Implemented | Verify stored receipts and separately retained result bytes offline. Keep legacy callers and previously approved results intact across failures, cancellation, deadlines and late responses |

### A — Contract inventory and offline fixture

The main baseline is `c56739f09a29ab0a6bbef3623e4dc55c58e17fdc`. The useful gap is between data we can represent and evidence we can rely on. Episode already has source, claim and narration IDs. Its current validator checks their structure and references. The committed CPU-cache Episode has an empty source list and claim entries with no source IDs, so compatibility with that validator is not evidence of sourcing. It remains a legacy fixture rather than the example for sourced P3 work. [Episode contract](../src/contracts/episode.ts) · [Episode validator](../scripts/validate-episode.mjs) · [Legacy episode](../episodes/cpu-cache/episode.json).

| Existing boundary | Reuse in P3 | Gap left to later increments |
| --- | --- | --- |
| Episode 1.0 | Keep sources, claims, narration and shot intent upstream. A claim can carry a confidence label, caveats, a value and a unit | Source location, evidence capture, claim review and change impact are not supplied by reference validation |
| P1.4 CreativePlanner and scoped Host | Feed approved inputs and the discovered tool catalogue to the existing proposal path. Keep exact tool versions, validation and execution grants with the Host | An actual provider adapter, its configuration, cost and retry boundaries, and safe per-call evidence are not part of the planner protocol |
| Project Graph 1.1 and P2 audio and video | Use the existing revisioned scene, timeline, asset and snapshot boundaries. Keep the episode identity as an editorial link | Upstream source and approval evidence must be linked to the delivery without introducing a second rendering timeline |
| Approved imports and content-addressed artifacts | Use already supported PNG and PCM WAV imports with retained bytes. Asset metadata can already carry license and attribution text | The presence of metadata does not prove permission. Separate sources, generation records and approved uses must remain attributable even when bytes deduplicate |
| Legacy Edge TTS recipe | Keep the existing CPU-cache demonstration working | The recipe creates one episode MP3. It does not provide versioned per-segment synthesis evidence or an approved Host WAV handoff |

[Planning boundary](P1.4-PLAN.md#a--planning-interface) · [Project contract](../src/contracts/project.ts) · [Approved imports](P1.3-PLAN.md#a--approved-png-imports) · [Artifact contract](../src/contracts/artifact.ts) · [Legacy TTS recipe](../scripts/voice/generate_narration.py).

The fixture `p3-1-a-cpu-cache` links two documentary claims, on cache hit and miss paths and locality, to a narration segment, shot intent and caption each. A third segment deliberately labels the A–B–A access sequence as illustrative, not hardware measurement and not a promise of a cache hit. The two sources are first-party records already in the repository, the CPU-cache storyboard and the showcase evidence. A fixture-local companion ties the original UTF-8 bytes and their SHA-256s to numbered quote ranges at the baseline commit. The companion is test data, not the P3 source contract or a substitute for independent research. [Episode fixture](../scripts/fixtures/p3-1-a/episode.json) · [Source evidence fixture](../scripts/fixtures/p3-1-a/source-evidence.json).

```sh
npm run accept:p3-1-a
```

The run uses the existing Episode validator for both the new fixture and the unchanged legacy example. It traces fixture IDs, checks the exact local source bytes and quotes, and exercises rejection of broken source or claim references and altered evidence. CI publishes `editorial-contract-baseline-evidence` from `out/editorial-contract-baseline/`. It includes the report, Episode fixture, source evidence companion and original source contents. [Acceptance script](../scripts/editorial-contract-baseline-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

This does not fetch live sources, validate factual truth automatically, grant a license, choose a vendor, run a provider or render a short. It does not change the Episode, Project Graph, tool or renderer contracts or make sourcing mandatory for existing episodes. B defines the evidence and review contract. C introduces provider ingress and P3.2 handles actual source retrieval and editorial review. Media attribution and use decisions belong to P3.5.

### B — Source and claim evidence

The opt-in companion has its own `1.0.0` schema and binds the Episode ID and full content hash. Existing Episode 1.0 files and their validator remain unchanged. `verifyEditorialEvidence(episode, bundle, sourceBytes)` takes an already validated Episode and a caller-supplied map of bytes keyed by their `sha256:<digest>` artifact IDs. Each source capture links an Episode source ID to an artifact, byte length and media type. The verifier checks the supplied bytes and does not fetch the source URL. [Contract types](../src/contracts/editorial-evidence.ts) · [Schema](../schemas/editorial-evidence.schema.json) · [Verifier](../src/platform/editorial-evidence.ts).

Each citation names the source and an exact locator. A `utf8-lines` locator checks the quoted text across inclusive, one-based lines, accepting LF and CRLF. A `json-pointer` locator uses RFC 6901 to compare a decoded JSON scalar, rejecting duplicate member names rather than silently selecting a value. Claims link citations through their IDs. An approved factual claim needs citation coverage for every declared source. Pending and rejected claims can remain incomplete. An illustrative claim has a disclosure and no factual citations or Episode source IDs.

Review is explicit. A `pending` record carries no decision metadata. An `approved` or `rejected` record carries the reviewer ID, timestamp, note and binding hash. The binding covers the claim and its own evidence rather than other claims or the review record. Changing those reviewed inputs invalidates the decision. Changing unrelated content still changes the full Episode hash, without necessarily invalidating another claim's review. Verification checks these bindings and records. It does not approve a claim, authenticate the reviewer, verify that a quote proves a scientific claim, or authorize use or publication.

```sh
npm run accept:p3-1-b
```

The offline acceptance checks capture bytes, locator resolution, claim classification and review binding on a small CPU-cache Episode fixture. CI publishes `editorial-evidence-contract-evidence` from `out/editorial-evidence-contract/`. The archive contains the report, companion, Episode fixture, storyboard and showcase evidence bytes. This step adds no provider, fetch operation, editing tool or renderer behavior. [Acceptance script](../scripts/editorial-evidence-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

### C — Minimum provider ingress

`createProviderIngress(config, adapters)` selects an adapter from the trusted application list. `adapterId` and `adapterVersion` pin its identity. `timeoutMs`, `maxRequestBytes`, `maxResponseBytes`, `maxCalls` and `maxConcurrentCalls` set the per-call deadline, byte limits, lifetime attempt budget and live-call limit. An `invoke(request, { signal })` call passes bytes to the adapter with an abort signal and makes at most one attempt. Its request does not select the provider. Provider-specific encoding, credentials and any network access belong to the adapter, not the ingress API or renderers.

An invocation returns `{ receipt, output? }`. The versioned receipt carries `invocationId`, the pinned `adapter`, `attempted` and a typed `outcome`. When recorded, `request` and `output` identify exact bytes by SHA-256 and byte length rather than storing either body. Output is present only on success. Invalid configuration fails before dispatch. Typed invocation outcomes distinguish rejected calls, provider and response failures, cancellation and deadline expiry. Raw adapter errors, configuration and credentials are not part of the receipt. A hash is an identity, not encryption or a promise of anonymity.

A deadline or cancellation ends ingress waiting and signals cancellation to the adapter. Late results do not become successful output. If the adapter does not settle promptly, its live-call slot stays occupied until its work settles. This does not guarantee that external work or charges can be stopped. Ingress does not publish an artifact, edit a project, authorize a tool or trigger rendering. D verifies local replay and preservation of already approved results.

```sh
npm run accept:p3-1-c
```

CI runs with in-process offline adapters and publishes `provider-ingress-evidence` from `out/provider-ingress-evidence/`. Inspect `evidence.json` and `receipts.json` for configuration, limits, failure and late-result cases. The artifact contains no raw payloads or credentials. [Contract types](../src/contracts/provider-ingress.ts) · [Receipt schema](../schemas/provider-ingress-receipt.schema.json) · [Ingress](../src/platform/provider-ingress.ts) · [Acceptance script](../scripts/provider-ingress-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

### D — Compatibility and failure replay

`replayProviderInvocation()` is a pure offline check of a stored P3.1-C receipt and caller-supplied bytes. It validates the strict receipt contract and matches the expected adapter ID and version. The exact request bytes must match the receipt's SHA-256 and byte length. A receipt without a request fingerprint, such as one for a pre-cancelled call, is rejected with `PROVIDER_REPLAY_REQUEST_UNVERIFIABLE`. Replaying a recorded success also requires separately retained output bytes matching both fields of its output fingerprint. The receipt itself carries no request or response body.

A result with `status: "replayed"` means the supplied evidence matches the stored record. The original provider outcome remains in `receipt.outcome`. A recorded failure, cancellation or timeout can match, but no output may be supplied for it or returned by replay.

Replay does not dispatch an adapter, use credentials, approve results, publish artifacts or overwrite existing content. A fingerprint match binds exact bytes to the receipt. It does not authenticate the provider or authorize use of the result. The caller must establish trust in the recording's provenance separately. The Episode and Project Graph contracts, writers and renderers remain unchanged.

```sh
npm run accept:p3-1-d
```

The acceptance checks legacy compatibility and verifies that previously approved content survives failures, cancellation, timeouts and late responses. CI runs it immediately after C and publishes `provider-replay-evidence` from `out/provider-replay-evidence/`. This closes the offline provider foundation. [Replay contract](../src/contracts/provider-replay.ts) · [Replay function](../src/platform/provider-replay.ts) · [Receipt schema](../schemas/provider-ingress-receipt.schema.json) · [Acceptance script](../scripts/provider-replay-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

## P3.2 — Research and evidence review

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — Reference intake | Implemented | Validate a standalone, manually supplied source list with version or retrieval date and page or section hints. Diagnose missing, blank and duplicate source IDs with paths |
| B — One research adapter | Implemented | Retrieve one allowlisted public GitHub Markdown source at a pinned commit and path, verify the blob identity and capture an exact section excerpt without granting it any authority |
| C — Claim links and review | Implemented | Validate scoped citation assessments and recorded decisions separately. Trace claim dependencies through existing narration, shot and caption links without changing the claim's meaning |
| D — Negative and update evidence | Implemented | Reject missing evidence and unsupported approval. Compare a source correction to identify affected claims and dependencies, plus unrelated approvals that remain valid and identical |

### A — Reference intake

Manual intake is an opt-in JSON file with `schemaVersion: "1.0.0"` and `sources`. Each source supplies an `id`, `title`, `reference` and `locators`. It must also carry a `version` or `retrievedOn` (a valid `YYYY-MM-DD` calendar date). Both can be recorded. `reference` is an inert URL, DOI or bibliographic label. The validator reads the intake file only and does not open or fetch anything named by a reference.

A page hint uses `{ "kind": "page", "page": 12, "endPage": 14 }`. Page numbers are positive integers, and `endPage` is optional and inclusive, with a value no smaller than `page`. A section hint uses `{ "kind": "section", "section": "3.2 Cache replacement" }`. These are user-supplied navigation hints, not verified citations or evidence of a claim. Missing and blank IDs report their field path. Duplicate IDs are compared exactly and report the first occurrence as well as the duplicate path.

```sh
npm run validate:reference-intake -- scripts/fixtures/p3-2-a/reference-intake.json
npm run accept:p3-2-a
```

CI runs the offline acceptance after provider replay and uploads `out/reference-intake-evidence/evidence.json` as `reference-intake-evidence`. Intake does not create claims, approve sources or alter the Episode or Project Graph schemas, editor actions or renderers. [Contract types](../src/contracts/reference-intake.ts) · [Schema](../schemas/reference-intake.schema.json) · [Validator](../src/platform/reference-intake.ts) · [Command](../scripts/validate-reference-intake.ts) · [Intake fixture](../scripts/fixtures/p3-2-a/reference-intake.json) · [Acceptance script](../scripts/reference-intake-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

### B — One research adapter

`createGitHubResearch(config, intake, fetcher?)` configures retrieval from the public GitHub Contents API for one fixed repository. The trusted caller supplies `owner`, `repository`, and `bindings` whose `{ sourceId, reference, commit, path }` entries authorize exact sources. The `reference` is compared verbatim without parsing it. An intake `version`, when present, must equal the pinned commit. A date-only intake still requires an explicit configured commit. The adapter builds its own HTTPS API request. It never follows a URL supplied by the intake or returned by GitHub, and it does not use credentials. Real network access occurs only when a caller explicitly configures and invokes retrieval using the default transport. There is no production Host wiring.

`retrieve(sourceId, locatorIndex, { signal }?)` selects a zero-based intake locator and resolves an exact ATX Markdown section heading in the pinned UTF-8 file. Provider ingress applies its existing deadline, request and result byte budgets, attempt and concurrency controls, and cancellation. The `limits` configuration also bounds the HTTP response, source and excerpt bytes. Missing sources or locators, missing or ambiguous headings, unsupported page hints and extracts beyond the limit have typed non-resolution results. Transport and provider-boundary failures retain an ingress receipt without a source capture.

A resolved capture includes the returned Git blob identity, the full source's SHA-256 and byte length, an immutable commit permalink, the exact excerpt with inclusive line numbers and a redacted provider receipt. The adapter checks that the returned bytes match the Git blob ID. The commit-to-path lookup relies on GitHub's API response rather than a separate Git tree proof. The excerpt is untrusted data. It does not establish factual truth, grant approval, authorize tools or change an Episode, Project Graph or render.

```sh
npm run accept:p3-2-b
```

Acceptance uses an offline deterministic HTTP test double with byte-exact CPU-cache fixture files from a pinned repository revision and a synthetic source containing instruction-like text. CI runs it after reference intake and uploads `out/github-research-evidence/evidence.json` as `github-research-evidence`. [Research contract](../src/contracts/github-research.ts) · [Research adapter](../src/platform/github-research.ts) · [Acceptance script](../scripts/github-research-acceptance.ts) · [Fixtures](../scripts/fixtures/p3-2-b/) · [CI workflow](../.github/workflows/video-engine.yml).

### C — Claim links and review

`verifyClaimReview(episode, evidence, sourceBytes, review)` verifies an opt-in `1.0.0` package tied to the Episode ID and content hash. It checks existing P3.1-B source captures and citation locators against the supplied bytes. Each factual review entry adds an author-supplied scope and one `supports`, `contradicts` or `context` assessment for each citation already linked to the claim. It neither introduces new links to captured evidence nor infers support from a quote.

Evidence state (`supported`, `unconfirmed`, `conflicting` or `illustrative`) is separate from the recorded editorial decision (`pending`, `approved` or `rejected`). A factual approval needs supporting assessments for all declared sources and no contradiction. Illustrations retain their disclosure and have no factual citations. The result preserves the statement, confidence, caveats, value and unit unchanged. It follows Episode links from the claim to narration and from narration to dependent shots and captions, rather than inferring dependencies from their text or timing.

The decision fingerprint binds the scoped claim, its own verified evidence and the supplied assessments. A match neither authenticates the author or reviewer nor grants approval to edit downstream material. The verifier does not judge scientific truth or change an existing decision, schema, project or render. It makes no live calls.

```sh
npm run accept:p3-2-c
```

The offline acceptance combines an existing-format CPU-cache teaching Episode, previously pinned source bytes and a synthetic competing estimate. CI runs it after GitHub retrieval and uploads `out/claim-review-evidence/evidence.json` as `claim-review-evidence`. [Claim review contract](../src/contracts/claim-review.ts) · [Schema](../schemas/claim-review.schema.json) · [Verifier](../src/platform/claim-review.ts) · [Acceptance script](../scripts/claim-review-acceptance.ts) · [Fixtures](../scripts/fixtures/p3-2-c/) · [CI workflow](../.github/workflows/video-engine.yml).

### D — Negative and update evidence

`compareClaimReviewRevisions(before, after)` accepts two snapshots of the same Episode ID. Each supplies `{ episode, evidence, sourceBytes, review }` and must pass the P3.1-B evidence and P3.2-C claim review checks independently. A corrected capture does not validate an old decision bound to the previous source bytes. The caller stages the corrected revision with a pending review or its own fresh, valid decision before comparison.

The report identifies added, removed or changed sources using metadata fingerprints and capture records. It also identifies added or removed claims and changes to a claim's scoped decision binding or explicit dependency links. Affected narration, shot and caption IDs include the relevant links on both sides, so removals remain visible. The report flags previous decisions that no longer bind. It identifies a retained approval only when the claim binding and verified approval record match exactly in both snapshots. The comparison is read-only. It does not copy or reopen reviews, approve material, update an Episode or Project Graph, or call a provider.

```sh
npm run accept:p3-2-d
```

Offline acceptance covers missing captured evidence, an unsupported claim and a synthetic worksheet correction. It checks that the old decision cannot validate with the corrected bytes, then compares a separately staged pending correction while confirming that an independent approval still matches despite shared downstream links. CI runs it after claim review and uploads `out/claim-review-update-evidence/evidence.json` as `claim-review-update-evidence`. This completes P3.2. [Comparison contract](../src/contracts/claim-review-update.ts) · [Comparison function](../src/platform/claim-review.ts) · [Acceptance script](../scripts/claim-review-update-acceptance.ts) · [Fixtures](../scripts/fixtures/p3-2-d/) · [CI workflow](../.github/workflows/video-engine.yml).

## P3.3 — LLM script and shot proposals

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — One LLM adapter | Implemented | Use one opt-in, bounded OpenAI Responses API adapter with the existing P1.4 planner. Check scoped proposals offline without executing them |
| B — Source-linked drafts | Implemented | Produce structured narration and shot intent from selected, verified and approved claims. Keep factual text and disclosures separate and bind the draft to its source claims locally |
| C — Validation and approved handoff | Next | Reject broken references, malformed proposals and out-of-scope edits. The existing Host applies approved changes by revision with no new renderer logic |
| D — Live trial and replay | Planned | Record an opt-in live trial against the configured adapter and a separate deterministic replay. Distinguish validated structure and tool execution from editorial accuracy |

### A — One LLM adapter

`createOpenAIPlanner(config, { apiKey, fetcher?, onReceipt? })` creates an opt-in adapter to pass to the existing `planCreativeStep`. The caller supplies an explicit concrete model ID and an API key. There is no fallback model. If explicitly invoked with the default transport, the adapter posts to `https://api.openai.com/v1/responses`, sends the configured credential as a bearer header, requests `store: false` and rejects redirects. An injected HTTP transport lets acceptance exercise the same protocol offline without using live settings or credentials. [Responses API reference](https://platform.openai.com/docs/api-reference/responses/create).

The caller selects the brief approved for transmission. The request's planning context includes the brief, project ID, and only currently offered tools' IDs, versions, descriptions and input schemas. A prior observation contributes only the tool identity and whether it succeeded. The adapter does not attach source captures, observation bodies or diagnostics, and does not enable remote tools. Provider ingress limits requests, decision bytes, calls and concurrency, and handles deadlines and cancellation. Separate caps limit the HTTP response body and the requested output tokens.

Choose a pinned model compatible with a single completed assistant text output. The adapter requires the exact returned model ID and rejects additional items, including reasoning and tool-call items. Its decision is an untrusted proposal. P1.4 discovery, exact tool versions and local input validation remain authoritative. The adapter does not execute tools or edit the project. The optional callback observes metadata-only provider ingress receipts. Receipt observation does not authorize a proposal or publish content.

```sh
npm run accept:p3-3-a
```

Acceptance checks scoped discovery and proposal validation in a disposable P1.4 Host without executing a proposal. It uses neither the live API nor operator credentials. CI runs it after the source correction checks and uploads `out/openai-planner-evidence/evidence.json` as `openai-planner-evidence`. The opt-in live trial and replay remain part of P3.3-D. [Adapter contract](../src/contracts/openai-planner.ts) · [Adapter](../src/platform/openai-planner.ts) · [P1.4 planner](../src/platform/creative-planner.ts) · [Acceptance script](../scripts/openai-planner-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

### B — Source-linked drafts

`createOpenAISourceDraftGenerator(config, { apiKey, fetcher?, onReceipt? })` is an opt-in drafting interface over the same fixed, bounded OpenAI Responses API transport. Its `.draft({ brief, claimIds, episode, evidence, sourceBytes, review }, signal?)` call independently verifies the supplied P3.2-C review and only accepts explicitly selected claims. Factual claims must be supported and approved. An illustration must be approved, and its verified disclosure remains attached to the claim. The request sends the supplied brief and selected claim content, including the relevant scope, unit, caveats and disclosure. It does not forward captured source bytes, reviewer records, or local binding fingerprints and does not enable tools.

The generated `1.0.0` proposal contains structured, separately labelled factual and illustrative narration and shot intent. Each item must cite selected claims matching its own kind. Shots can only link to existing narration in the same draft, and those links do not confer claim support in either direction. The provider does not assign status, provenance or permissions. Local code attaches the verified Episode content hash and exact claim bindings with status `draft`. The checks cover structure and links, not factual accuracy of generated text. No tool executes and no Episode, Project Graph or render is changed or published.

```sh
npm run accept:p3-3-b
```

Acceptance reuses the CPU-cache teaching Episode and retained source captures with an injected offline HTTP transport. CI runs it after the P3.3-A planner checks and uploads `out/source-linked-draft-evidence/evidence.json` as `source-linked-draft-evidence`. P3.3-C covers validation for handoff and explicit approval to apply the draft. The opt-in live trial and replay remain in D. [Draft contract](../src/contracts/source-linked-draft.ts) · [Schema](../schemas/source-linked-draft.schema.json) · [Generator](../src/platform/source-linked-draft.ts) · [Acceptance script](../scripts/source-linked-draft-acceptance.ts) · [CI workflow](../.github/workflows/video-engine.yml).

## P3.4 — Segment TTS

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — Segment and voice contract | Planned | Pin approved text, stable segment IDs, language, voice, provider configuration identity and expected audio output. Voice changes are explicit |
| B — One TTS adapter | Planned | Generate Mandarin narration through one configured adapter, validate and normalize to supported PCM WAV, and retain the original invocation evidence with the result |
| C — Timed placement and selective regeneration | Planned | Place segment audio and captions through the existing timeline path. Editing one segment updates only its dependent audio and cue timing, with decoded alignment evidence |
| D — Failure and restoration | Planned | Timeout or invalid audio leaves the approved snapshot and prior delivery intact. Reopen and render the approved short without another synthesis call |

## P3.5 — Media rights and provenance

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — Evidence and rights policy | Planned | Define how to record origin, attribution, terms and approval of a specific use for supplied and generated media. Missing or uncertain terms do not count as approval |
| B — One media adapter | Planned | Retrieve or generate a bounded image through one configured source. Inspect content type and size and hand the candidate to the existing approved PNG import path |
| C — Approved import and attribution | Planned | Retain source or generation evidence, approved use and attribution with the asset identity and the delivery evidence. Keep those records per use rather than overwriting shared blob metadata |
| D — Rejection and recovery | Planned | Verify unknown permission, invalid media and independently attributed uses of identical bytes. Reopen an approved snapshot and reproduce the delivery from retained dependencies |

## P3.6 — End-to-end delivery

| Step | Status | Completion evidence |
| --- | --- | --- |
| A — One complete brief | Planned | Use one small brief to move from sources and reviewed claims through structured script, narration, media and an approved Project Graph delivery |
| B — A second topic | Planned | Repeat the workflow on another topic using the same contracts and renderer. No topic-specific renderer or privileged template is necessary |
| C — Targeted revision and recovery | Planned | Correct one claim or replace one asset, revise the affected material and preserve unrelated approved content. Missing inputs produce a clear outcome and do not replace a good delivery |
| D — Release evidence | Planned | Retain the playable short, snapshot and receipt IDs, linked sources and claims, attribution and approval records, and redacted replay evidence. Reopen and verify the approved delivery offline. Report actual live provider evidence separately and leave human presentation review open |
