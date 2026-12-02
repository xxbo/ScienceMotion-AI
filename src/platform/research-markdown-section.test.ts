import assert from "node:assert/strict";
import test from "node:test";
import { extractResearchSection } from "./research-markdown-section";

const limit = 8_192;
const extract = (text: string, heading: string, maxBytes = limit) =>
  extractResearchSection(Buffer.from(text, "utf8"), heading, maxBytes);
const found = (startLine: number, endLine: number, quote: string) => ({
  status: "found", locator: { kind: "utf8-lines", startLine, endLine, quote },
});

test("section locator keeps the exact heading, subordinate headings and content across CRLF and LF", () => {
  const content = "\uFEFF## 方法 #缓存  ###\r\n  样本   \n### 结果\r\n延迟（ns）\r\n\r\n# 下一章\r\n不属于本节\r\n";
  assert.deepEqual(extract(content, "方法 #缓存"), found(1, 5, "## 方法 #缓存  ###\n  样本   \n### 结果\n延迟（ns）\n"));
  assert.deepEqual(extract(content, "结果"), found(3, 5, "### 结果\n延迟（ns）\n"));
});

test("end-of-file quotes match editorial line numbering with and without a terminal newline", () => {
  for (const suffix of ["", "\n", "\r\n"]) {
    assert.deepEqual(extract("Preface\n# Summary\nLast line" + suffix, "Summary"), found(2, 3, "# Summary\nLast line"));
  }
  assert.deepEqual(extract("# Summary\nLast line\n\n", "Summary"), found(1, 3, "# Summary\nLast line\n"));
  assert.deepEqual(extract("# Summary\r\nLast\rnot a line break", "Summary"), found(1, 2, "# Summary\nLast\rnot a line break"));
});

test("backtick and tilde fences hide heading-like text without removing it from a quote", () => {
  const lines = [
    "  ````markdown", "# Target", "```", "## Target", "~~~~", "# Target", "```` not a close", "# Target", "````` \t",
    "## Target", "~~~txt", "# Not a boundary", "```", "## Target", "  ~~~~~ \t", "### Nested", "Nested text", "## Peer", "Other section",
  ];
  assert.deepEqual(extract(lines.join("\n"), "Target"), found(10, 17, lines.slice(9, 17).join("\n")));
  assert.deepEqual(extract(lines.join("\n"), "Not a boundary"), { status: "section-not-found" });
  assert.deepEqual(extract("# Target\n~~~\n# Target\n# Peer\n", "Target"), found(1, 4, "# Target\n~~~\n# Target\n# Peer"));
  assert.deepEqual(extract("```a`b\n# Target\n", "Target"), found(2, 2, "# Target"), "Backtick info strings containing backticks are not fences");
});

test("only standalone ATX headings with an exact title match, apart from heading delimiters", () => {
  const lines = ["Target", "======", "\\# Target", "#Target", "####### Target", "    # Target", "# target",
    "   ###\tTarget\t##### \t", "Body", "### ###", "Not part of the section"];
  assert.deepEqual(extract(lines.join("\n"), "Target"), found(8, 9, "   ###\tTarget\t##### \t\nBody"));
  assert.deepEqual(extract("# **Target**\n", "Target"), { status: "section-not-found" });
  assert.deepEqual(extract("# **Target**\n", "**Target**"), found(1, 1, "# **Target**"));
  assert.deepEqual(extract("# C#\n# C\\###\n", "C#"), found(1, 1, "# C#"));
  assert.deepEqual(extract("# C#\n# C\\###\n", "C\\###"), found(2, 2, "# C\\###"));
});

test("titles repeated outside the first section or on a subordinate heading are ambiguous", () => {
  for (const source of ["# Target\nText\n# Peer\n## Target ##\n", "# Target\n## Target\n"]) {
    assert.deepEqual(extract(source, "Target"), { status: "section-ambiguous" });
  }
  assert.deepEqual(extract("# target\n", "Target"), { status: "section-not-found" });
});

test("extract limit measures normalized quote bytes and never returns a truncated locator", () => {
  const body = "# 问\n𠮷";
  const length = Buffer.byteLength(body);
  assert.ok(length > body.length);
  const input = "\uFEFF# 问\r\n𠮷\r\n";
  assert.deepEqual(extract(input, "问", length), found(1, 2, body));
  for (const max of [length - 1, 0]) assert.deepEqual(extract(input, "问", max), { status: "extract-limit" });
});

test("fatal UTF-8 decoding rejects the whole capture, even bytes after the selected section", () => {
  const invalid = Buffer.concat([Buffer.from("# Target\nText\n# Other\n"), Buffer.from([0xC3, 0x28])]);
  assert.throws(() => extractResearchSection(invalid, "Target", limit), { message: "Research source is not valid UTF-8" });
});
