import type { EditorialLocator } from "../contracts/editorial-evidence";

type SectionLocator = Extract<EditorialLocator, { kind: "utf8-lines" }>;
type SectionExtract = { status: "found"; locator: SectionLocator } |
  { status: "section-not-found" | "section-ambiguous" | "extract-limit" };

const utf8 = new TextDecoder("utf-8", { fatal: true });
const space = (character: string | undefined) => character === " " || character === "\t";
const fencePrefix = /^ {0,3}(`{3,}|~{3,})/;

function headingAt(line: string) {
  const marker = /^ {0,3}(#{1,6})/.exec(line);
  if (!marker) return;
  let start = marker[0].length, end = line.length;
  if (start < end && !space(line[start])) return; // Also excludes runs of more than six opening hashes.
  while (end > start && space(line[end - 1])) end--;
  let closing = end;
  while (closing > start && line[closing - 1] === "#") closing--;
  // A closing run is optional and must be separated by a space or tab.
  if (closing < end && space(line[closing - 1])) {
    end = closing;
    while (end > start && space(line[end - 1])) end--;
  }
  while (start < end && space(line[start])) start++;
  return { level: marker[1].length, title: line.slice(start, end) };
}

/** Select a unique standalone ATX heading and quote exact source lines. No Markdown is executed or rewritten. */
export function extractResearchSection(bytes: Uint8Array, heading: string, maxExtractBytes: number): SectionExtract {
  let text: string;
  try { text = utf8.decode(bytes); }
  catch { throw new Error("Research source is not valid UTF-8"); }
  // Same decoding, line numbering and terminal-newline treatment as editorial evidence verification.
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();

  let fence: string | undefined;
  let section: { start: number; level: number; end?: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const marker = fencePrefix.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && /^[ \t]*(?![\s\S])/.test(line.slice(marker[0].length))) fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !line.slice(marker[0].length).includes("`"))) {
      fence = marker[1];
      continue;
    }

    const parsed = headingAt(line);
    if (!parsed) continue;
    if (section && section.end === undefined && parsed.level <= section.level) section.end = index;
    if (parsed.title !== heading || !parsed.title) continue;
    if (section) return { status: "section-ambiguous" };
    section = { start: index, level: parsed.level };
  }
  if (!section) return { status: "section-not-found" };

  const end = section.end ?? lines.length;
  if (!Number.isSafeInteger(maxExtractBytes) || maxExtractBytes < 0) return { status: "extract-limit" };
  let length = 0;
  for (let index = section.start; index < end; index++) {
    length += Buffer.byteLength(lines[index], "utf8") + (index === section.start ? 0 : 1);
    if (length > maxExtractBytes) return { status: "extract-limit" };
  }
  const locator: SectionLocator = { kind: "utf8-lines", startLine: section.start + 1, endLine: end,
    quote: lines.slice(section.start, end).join("\n") };
  return { status: "found", locator };
}
