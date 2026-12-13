import assert from "node:assert/strict";
import test from "node:test";
import {
  clampPreviewHeight,
  classifyPreviewKind,
  looksLikeSvgDocument,
  normalizeSvgForImg,
  prepareSvgDocument,
} from "../../src/ui/shared/primitives/markdown/code-preview-utils.ts";
import { grammarForHint, supportsHighlighting } from "../../src/ui/shared/primitives/markdown/highlight.ts";

test("classifyPreviewKind recognizes html, svg, and mermaid case-insensitively", () => {
  assert.equal(classifyPreviewKind("html"), "html");
  assert.equal(classifyPreviewKind("HTML"), "html");
  assert.equal(classifyPreviewKind("svg"), "svg");
  assert.equal(classifyPreviewKind("SVG"), "svg");
  assert.equal(classifyPreviewKind("mermaid"), "mermaid");
  assert.equal(classifyPreviewKind("Mermaid"), "mermaid");
  assert.equal(classifyPreviewKind("typescript"), undefined);
  assert.equal(classifyPreviewKind(undefined), undefined);
});

test("SVG helpers validate root tags, inject xmlns, and materialize intrinsic viewBox dimensions", () => {
  assert.equal(looksLikeSvgDocument("<svg><circle r=\"10\" /></svg>"), true);
  assert.equal(looksLikeSvgDocument("<path d=\"M0 0 L10 10\" />"), false);

  const normalized = normalizeSvgForImg('<svg viewBox="0 0 320.4 180.2" width="100%"><rect width="320" height="180" /></svg>');
  assert.match(normalized, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(normalized, /width="321"/);
  assert.match(normalized, /height="181"/);

  const prepared = prepareSvgDocument('<svg viewBox="0 0 100 50"><rect width="100" height="50" /></svg>');
  assert.equal(prepared.ok, true);
  if (prepared.ok) {
    assert.match(prepared.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(prepared.svg, /width="100"/);
    assert.match(prepared.svg, /height="50"/);
  }

  const invalid = prepareSvgDocument("<div>not an svg</div>");
  assert.equal(invalid.ok, false);
});

test("clampPreviewHeight bounds finite values and falls back on invalid inputs", () => {
  assert.equal(clampPreviewHeight(40), 120);
  assert.equal(clampPreviewHeight(300.2), 301);
  assert.equal(clampPreviewHeight(5000), 560);
  assert.equal(clampPreviewHeight(Number.NaN), 120);
  assert.equal(clampPreviewHeight(Number.POSITIVE_INFINITY), 120);
});

test("Shiki aliases resolve svg to xml and mermaid to mermaid", () => {
  assert.equal(grammarForHint("svg"), "xml");
  assert.equal(grammarForHint("mermaid"), "mermaid");
  assert.equal(grammarForHint("html"), "html");
  assert.equal(supportsHighlighting("svg"), true);
  assert.equal(supportsHighlighting("mermaid"), true);
});
