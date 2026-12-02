/** A trusted, locally registered adapter. Credentials belong to its implementation, not requests or receipts. */
export interface ProviderAdapter {
  id: string;
  version: string;
  invoke(request: Uint8Array, signal: AbortSignal): Promise<Uint8Array> | Uint8Array;
}

/** Trusted application configuration for one fixed adapter and its local call limits. */
export interface ProviderIngressConfig {
  adapterId: string;
  adapterVersion: string;
  timeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxCalls: number;
  maxConcurrentCalls: number;
}

/** Fingerprint of exact bytes, not a payload or an authorization to retain one. */
export interface ProviderPayloadIdentity {
  sha256: string;
  byteLength: number;
}

export type ProviderOutcome =
  | { status: "succeeded" }
  | { status: "cancelled"; code: "PROVIDER_CANCELLED" }
  | { status: "timed-out"; code: "PROVIDER_DEADLINE" }
  | { status: "failed"; code: "PROVIDER_FAILURE" | "PROVIDER_RESPONSE_INVALID" | "PROVIDER_RESPONSE_LIMIT" }
  | { status: "rejected"; code: "PROVIDER_REQUEST_INVALID" | "PROVIDER_REQUEST_LIMIT" | "PROVIDER_CALL_LIMIT" | "PROVIDER_BUSY" };

/** Allowlisted invocation evidence. It contains neither raw adapter errors nor input/output bytes. */
export interface ProviderIngressReceipt {
  schemaVersion: "1.0.0";
  invocationId: string;
  adapter: { id: string; version: string };
  attempted: boolean;
  request?: ProviderPayloadIdentity;
  output?: ProviderPayloadIdentity;
  outcome: ProviderOutcome;
}

export interface ProviderIngressResult {
  receipt: ProviderIngressReceipt;
  /** Returned to the caller on success, separate from the redacted receipt. */
  output?: Uint8Array;
}

export interface ProviderIngress {
  invoke(request: Uint8Array, options?: { signal?: AbortSignal }): Promise<ProviderIngressResult>;
}
