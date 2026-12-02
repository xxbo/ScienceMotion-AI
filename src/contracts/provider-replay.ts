import type { ProviderIngressReceipt } from "./provider-ingress";

/** Compare a retained 1.0 receipt against caller-pinned identity and independently supplied bytes. */
export interface ProviderReplayInput {
  receipt: unknown;
  adapter: Readonly<ProviderIngressReceipt["adapter"]>;
  request: Uint8Array;
  /** Separately retained bytes, required for a recorded success and forbidden otherwise. */
  output?: Uint8Array;
}

export type ProviderReplayRejection =
  | "PROVIDER_REPLAY_RECEIPT_INVALID"
  | "PROVIDER_REPLAY_ADAPTER_MISMATCH"
  | "PROVIDER_REPLAY_REQUEST_UNVERIFIABLE"
  | "PROVIDER_REPLAY_REQUEST_MISMATCH"
  | "PROVIDER_REPLAY_OUTPUT_MISSING"
  | "PROVIDER_REPLAY_OUTPUT_MISMATCH"
  | "PROVIDER_REPLAY_OUTPUT_UNEXPECTED";

/** A replay matches a recording, not a new provider call or a publication/approval decision. */
export type ProviderReplayResult =
  | { status: "replayed"; receipt: ProviderIngressReceipt; output?: Uint8Array }
  | { status: "rejected"; code: ProviderReplayRejection };
