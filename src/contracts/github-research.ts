import type { EditorialLocator } from "./editorial-evidence";
import type { ProviderIngressConfig, ProviderIngressReceipt, ProviderPayloadIdentity } from "./provider-ingress";

/** Trusted app configuration. The recorded reference is an exact input identity, not a fetch URL. */
export interface GitHubResearchBinding {
  sourceId: string;
  reference: string;
  /** Full immutable Git commit identity. */
  commit: string;
  path: string;
}

export interface GitHubResearchConfig {
  owner: string;
  repository: string;
  bindings: readonly GitHubResearchBinding[];
  limits: Omit<ProviderIngressConfig, "adapterId" | "adapterVersion"> & {
    maxWireBytes: number;
    maxSourceBytes: number;
    maxExtractBytes: number;
  };
}

/** Identity of the actual verified Git blob and its exact contents, before newline normalization. */
export interface GitHubResearchSource extends ProviderPayloadIdentity {
  owner: string;
  repository: string;
  path: string;
  commit: string;
  blobSha: string;
  permalink: string;
  mediaType: "text/markdown";
}

type Lookup = { schemaVersion: "1.0.0"; sourceId: string };
type InputReason = "unregistered-source" | "invalid-locator" | "unsupported-locator";
type ExtractReason = "section-not-found" | "section-ambiguous" | "extract-limit";

/** Data for later review. Retrieving a quote does not approve a source, authorize a tool or verify a claim. */
export type GitHubResearchResult = Lookup & (
  | { status: "resolved"; source: GitHubResearchSource; locator: Extract<EditorialLocator, { kind: "utf8-lines" }>;
      receipt: ProviderIngressReceipt }
  | { status: "not-resolved"; reason: InputReason; receipt?: never }
  | { status: "not-resolved"; reason: "source-not-found"; receipt: ProviderIngressReceipt }
  | { status: "not-resolved"; reason: ExtractReason; source: GitHubResearchSource; receipt: ProviderIngressReceipt }
  | { status: "provider-error"; receipt: ProviderIngressReceipt }
);

export interface GitHubResearch {
  /** Resolve one existing source ID and a zero-based index into that source's manual locators. */
  retrieve(sourceId: string, locatorIndex: number, options?: { signal?: AbortSignal }): Promise<GitHubResearchResult>;
}
