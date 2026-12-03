import type { ProviderIngressConfig, ProviderIngressReceipt } from "./provider-ingress";

/** Trusted configuration for one explicitly selected Responses API model. */
export interface OpenAIPlannerConfig {
  model: string;
  limits: Omit<ProviderIngressConfig, "adapterId" | "adapterVersion"> & {
    maxWireBytes: number;
    maxOutputTokens: number;
  };
}

/** Host-injected credential and optional observer for redacted ingress receipts. */
export interface OpenAIPlannerOptions {
  apiKey: string;
  fetcher?: typeof fetch;
  onReceipt?: (receipt: ProviderIngressReceipt) => void | Promise<void>;
}
