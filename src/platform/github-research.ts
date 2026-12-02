import { createHash } from "node:crypto";
import type { GitHubResearch, GitHubResearchBinding, GitHubResearchConfig, GitHubResearchResult, GitHubResearchSource } from "../contracts/github-research";
import type { ProviderAdapter } from "../contracts/provider-ingress";
import type { ReferenceIntakeSource } from "../contracts/reference-intake";
import { fetchGitHubResearchSource } from "./github-research-source";
import { createProviderIngress, ProviderIngressConfigError } from "./provider-ingress";
import { validateReferenceIntake } from "./reference-intake";
import { extractResearchSection } from "./research-markdown-section";

const adapterId = "github.contents", adapterVersion = "1.0.0";
const schemaVersion = "1.0.0" as const;
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { fatal: true });
const serialize = (value: unknown) => encoder.encode(JSON.stringify(value));

export class GitHubResearchConfigError extends Error {
  readonly code = "GITHUB_RESEARCH_CONFIG_INVALID";
  constructor(message: string) { super(message); this.name = "GitHubResearchConfigError"; }
}

function requireConfig(condition: unknown, message: string): asserts condition {
  if (!condition) throw new GitHubResearchConfigError(message);
}

function validPath(path: unknown): path is string {
  if (typeof path !== "string" || !/\.(?:md|markdown)$/i.test(path) || /[\\\u0000-\u001f\u007f]/.test(path)) return false;
  if (!path.split("/").every(segment => segment && segment !== "." && segment !== "..")) return false;
  try { encodeURIComponent(path); return true; }
  catch { return false; }
}

type BoundSource = { binding: GitHubResearchBinding; record: ReferenceIntakeSource };
type ProviderRecord = Omit<Extract<GitHubResearchResult, { status: "resolved" }>, "receipt"> |
  Omit<Extract<GitHubResearchResult, { status: "not-resolved"; reason: "source-not-found" }>, "receipt"> |
  Omit<Extract<GitHubResearchResult, { status: "not-resolved"; source: GitHubResearchSource }>, "receipt">;

/** A single public GitHub Contents adapter. There is no Host, renderer or tool execution interface. */
export function createGitHubResearch(config: GitHubResearchConfig, intake: unknown, fetcher: typeof fetch = globalThis.fetch): GitHubResearch {
  const validated = validateReferenceIntake(intake);
  requireConfig(validated.ok, "Supply a valid manual reference intake.");
  requireConfig(config && typeof config === "object" && typeof fetcher === "function", "Supply a GitHub research configuration.");
  const { owner, repository } = config;
  requireConfig(typeof owner === "string" && /^[a-z0-9-]+$/i.test(owner) && !/\s/.test(owner) &&
    typeof repository === "string" && /^[a-z0-9_.-]+$/i.test(repository) && !/\s/.test(repository) &&
    repository !== "." && repository !== "..", "Supply a GitHub owner and repository name.");

  requireConfig(config.limits && typeof config.limits === "object", "Supply explicit research limits.");
  const { timeoutMs, maxRequestBytes, maxResponseBytes, maxCalls, maxConcurrentCalls,
    maxWireBytes, maxSourceBytes, maxExtractBytes } = config.limits;
  requireConfig([maxWireBytes, maxSourceBytes, maxExtractBytes].every(n => Number.isSafeInteger(n) && n > 0),
    "Supply positive integral wire, source and extract byte limits.");
  requireConfig(Array.isArray(config.bindings) && config.bindings.length > 0, "Register at least one trusted source binding.");
  const records = new Map(validated.intake.sources.map(source => [source.id, source]));
  const bound = new Map<string, BoundSource>();
  for (const row of config.bindings) {
    requireConfig(row && typeof row === "object", "Each trusted binding must be a source record.");
    const { sourceId, reference, commit, path } = row;
    const record = records.get(sourceId);
    requireConfig(record && reference === record.reference, "Bind an intake source ID and its exact reference.");
    requireConfig(!bound.has(sourceId), "An intake source can have only one GitHub binding.");
    requireConfig(typeof commit === "string" && commit.length === 40 && /^[a-f0-9]{40}$/.test(commit) &&
      (record.version === undefined || commit === record.version), "Pin a full commit that matches the recorded version when present.");
    requireConfig(validPath(path), "Bind a repository-relative Markdown path.");
    bound.set(sourceId, { binding: { sourceId, reference, commit, path }, record });
  }

  const adapter: ProviderAdapter = {
    id: adapterId, version: adapterVersion,
    async invoke(bytes, signal) {
      const { sourceId, locatorIndex } = JSON.parse(decoder.decode(bytes)) as { sourceId: string; locatorIndex: number };
      // Only retrieve() invokes this private adapter, after validating the source ID and locator index.
      const selected = bound.get(sourceId);
      const hint = selected?.record.locators[locatorIndex];
      if (!selected || hint?.kind !== "section") throw new Error("Invalid private research lookup");
      const { commit, path } = selected.binding;
      const remote = await fetchGitHubResearchSource({ owner, repository, commit, path, maxWireBytes, maxSourceBytes }, signal, fetcher);
      const common = { schemaVersion, sourceId };
      if (remote.status === "not-found") {
        return serialize({ ...common, status: "not-resolved", reason: "source-not-found" } satisfies ProviderRecord);
      }
      const source: GitHubResearchSource = {
        owner, repository, path, commit, blobSha: remote.blobSha,
        permalink: "https://github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repository) +
          "/blob/" + commit + "/" + path.split("/").map(encodeURIComponent).join("/"),
        sha256: createHash("sha256").update(remote.bytes).digest("hex"),
        byteLength: remote.bytes.byteLength, mediaType: "text/markdown",
      };
      const extract = extractResearchSection(remote.bytes, hint.section, maxExtractBytes);
      if (extract.status !== "found") {
        return serialize({ ...common, status: "not-resolved", reason: extract.status, source } satisfies ProviderRecord);
      }
      return serialize({ ...common, status: "resolved", source, locator: extract.locator } satisfies ProviderRecord);
    },
  };
  let ingress: ReturnType<typeof createProviderIngress>;
  try {
    ingress = createProviderIngress({ adapterId, adapterVersion, timeoutMs, maxRequestBytes, maxResponseBytes, maxCalls, maxConcurrentCalls }, [adapter]);
  } catch (error) {
    if (error instanceof ProviderIngressConfigError) throw new GitHubResearchConfigError("Supply valid provider ingress limits.");
    throw error;
  }

  return {
    async retrieve(sourceId, locatorIndex, options) {
      const common = { schemaVersion, sourceId }, selected = bound.get(sourceId);
      if (!selected) return { ...common, status: "not-resolved", reason: "unregistered-source" };
      const hint = Number.isSafeInteger(locatorIndex) && locatorIndex >= 0 ? selected.record.locators[locatorIndex] : undefined;
      if (!hint) return { ...common, status: "not-resolved", reason: "invalid-locator" };
      if (hint.kind !== "section") return { ...common, status: "not-resolved", reason: "unsupported-locator" };

      const { receipt, output } = await ingress.invoke(serialize({ sourceId, locatorIndex }), options);
      if (receipt.outcome.status !== "succeeded" || output === undefined) return { ...common, status: "provider-error", receipt };
      // Only our registered adapter serializes this object. No GitHub header, JSON field or
      // document text is parsed as a second response envelope or interpreted as an action.
      const result = JSON.parse(decoder.decode(output)) as ProviderRecord;
      return { ...result, receipt };
    },
  };
}
