import { createHash } from "node:crypto";
import { abortable } from "./abortable";

interface GitHubResearchSourceInput {
  owner: string;
  repository: string;
  commit: string;
  path: string;
  maxWireBytes: number;
  maxSourceBytes: number;
}

type GitHubResearchSourceResult =
  | { status: "not-found" }
  | { status: "found"; blobSha: string; bytes: Uint8Array };

const invalidSource = () => new Error("GitHub research source could not be retrieved and verified");

function cancelBody(body: { cancel(): Promise<unknown> } | null) {
  // A stalled underlying cancellation must not hold up rejection or cancellation.
  try { void body?.cancel().catch(() => {}); } catch { /* Best-effort cleanup only. */ }
}

async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const size = Number(declaredLength);
    if (!/^\d+$/.test(declaredLength) || !Number.isSafeInteger(size) || size > maxBytes) {
      cancelBody(response.body);
      throw invalidSource();
    }
  }
  if (!response.body) throw invalidSource();
  const reader = response.body.getReader();
  let buffer = Buffer.allocUnsafe(Math.min(maxBytes, 8192)), length = 0, complete = false;
  try {
    for (;;) {
      const { value, done } = await abortable(signal, () => reader.read());
      if (done) { complete = true; return buffer.subarray(0, length); }
      if (value.byteLength > maxBytes - length) throw invalidSource();
      const nextLength = length + value.byteLength;
      if (nextLength > buffer.byteLength) {
        const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(nextLength, buffer.byteLength * 2)));
        buffer.copy(next, 0, 0, length);
        buffer = next;
      }
      buffer.set(value, length);
      length = nextLength;
    }
  } finally {
    if (!complete) cancelBody(reader);
    reader.releaseLock();
  }
}

/** Retrieve one configured repository path at a pinned commit. Response links and source text are inert. */
export async function fetchGitHubResearchSource(input: GitHubResearchSourceInput, signal: AbortSignal,
  fetcher: typeof fetch): Promise<GitHubResearchSourceResult> {
  try {
    signal.throwIfAborted();
    const { owner, repository, commit, path, maxWireBytes, maxSourceBytes } = input;
    const contentPath = path.split("/").map(segment => encodeURIComponent(segment)).join("/");
    const endpoint = new URL(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/contents/${contentPath}`);
    endpoint.searchParams.set("ref", commit);
    const response = await fetcher(endpoint.toString(), { method: "GET", signal, credentials: "omit", redirect: "error",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
    if (signal.aborted || response.redirected || response.status !== 200) {
      cancelBody(response.body);
      signal.throwIfAborted();
      if (!response.redirected && response.status === 404) return { status: "not-found" };
      throw invalidSource();
    }

    const wire = await readBoundedBody(response, maxWireBytes, signal);
    signal.throwIfAborted();
    const file: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire));
    if (typeof file !== "object" || file === null || Array.isArray(file)) throw invalidSource();
    const summary = file as Record<string, unknown>;
    const { type, path: filePath, size, sha, encoding, content } = summary;
    if (type !== "file" || filePath !== path || encoding !== "base64" || typeof size !== "number" ||
        !Number.isSafeInteger(size) || size < 0 || size > maxSourceBytes || typeof sha !== "string" || sha.length !== 40 ||
        !/^[a-f0-9]+$/.test(sha) || typeof content !== "string") throw invalidSource();
    // GitHub wraps with line breaks; comparison to a fresh encoding rejects every other noncanonical spelling.
    const encoded = content.replace(/\r?\n/g, "");
    if (encoded.length !== 4 * Math.ceil(size / 3)) throw invalidSource();
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength !== size || bytes.toString("base64") !== encoded ||
        createHash("sha1").update(`blob ${size}\0`).update(bytes).digest("hex") !== sha) throw invalidSource();
    return { status: "found", blobSha: sha, bytes: new Uint8Array(bytes) };
  } catch {
    signal.throwIfAborted();
    throw invalidSource();
  }
}
