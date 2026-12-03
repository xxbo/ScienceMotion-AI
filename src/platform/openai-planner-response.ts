import { abortable } from "./abortable";

interface OpenAIPlannerResponseSettings {
  model: string;
  apiKey: string;
  maxWireBytes: number;
}

const responsesEndpoint = "https://api.openai.com/v1/responses";
const unavailable = () => new Error("OpenAI planner response could not be retrieved and verified");

function cancelBody(body: { cancel(): Promise<unknown> } | null) {
  // A stalled cancellation must not hold up the provider deadline or rejection.
  try { void body?.cancel().catch(() => {}); } catch { /* Best-effort cleanup only. */ }
}

async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (!/^\d+$/.test(declaredLength) || !Number.isSafeInteger(size) || size > maxBytes) {
      cancelBody(response.body);
      throw unavailable();
    }
  }
  if (!response.body) throw unavailable();
  let bytes = new Uint8Array(Math.min(maxBytes, 8192)), length = 0, complete = false;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await abortable(signal, () => reader.read());
      if (done) { complete = true; return bytes.subarray(0, length); }
      if (!(value instanceof Uint8Array) || value.byteLength > maxBytes - length) throw unavailable();
      const nextLength = length + value.byteLength;
      if (nextLength > bytes.byteLength) {
        const next = new Uint8Array(Math.min(maxBytes, Math.max(nextLength, bytes.byteLength * 2)));
        next.set(bytes.subarray(0, length));
        bytes = next;
      }
      bytes.set(value, length);
      length = nextLength;
    }
  } finally {
    if (!complete) cancelBody(reader);
    reader.releaseLock();
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}

function singleItem(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) throw unavailable();
  return record(value[0]);
}

/** Send the exact ingress request bytes once and return only a completed decision's UTF-8 text bytes. */
export async function readOpenAIPlannerResponse(body: Uint8Array, settings: OpenAIPlannerResponseSettings,
  signal: AbortSignal, fetcher: typeof fetch): Promise<Uint8Array> {
  try {
    signal.throwIfAborted();
    const { model, apiKey, maxWireBytes } = settings;
    const response = await fetcher(responsesEndpoint, { method: "POST", signal, credentials: "omit", redirect: "error",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
      body: new Uint8Array(body) });
    if (signal.aborted || response.redirected || response.status !== 200) {
      cancelBody(response.body);
      signal.throwIfAborted();
      throw unavailable();
    }
    const wire = await readBoundedBody(response, maxWireBytes, signal);
    signal.throwIfAborted();
    const envelope = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire)));
    if (envelope.object !== "response" || envelope.status !== "completed" || envelope.model !== model ||
        envelope.error != null || envelope.incomplete_details != null) throw unavailable();
    const message = singleItem(envelope.output);
    if (message.type !== "message" || message.role !== "assistant" || message.status !== "completed") throw unavailable();
    const content = singleItem(message.content);
    if (content.type !== "output_text" || typeof content.text !== "string" || /[\uD800-\uDFFF]/u.test(content.text)) throw unavailable();
    return new TextEncoder().encode(content.text);
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
}
