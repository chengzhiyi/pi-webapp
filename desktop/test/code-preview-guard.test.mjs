import test from "node:test";
import assert from "node:assert/strict";
import { allowSubframeNavigation } from "../src/app/backend.mjs";

const backend = "http://127.0.0.1:19327/#0123456789abcdef0123456789abcdef";

test("subframe navigation permits local preview sandboxes and blocks external/unsafe URLs", () => {
  assert.equal(allowSubframeNavigation("http://127.0.0.1:19327/preview/html-sandbox", backend), true);
  assert.equal(allowSubframeNavigation("http://127.0.0.1:19327/preview/mermaid-renderer", backend), true);
  assert.equal(allowSubframeNavigation("about:blank", backend), true);
  assert.equal(allowSubframeNavigation("about:srcdoc", backend), true);

  assert.equal(allowSubframeNavigation("https://example.com/", backend), false);
  assert.equal(allowSubframeNavigation("http://example.com/", backend), false);
  assert.equal(allowSubframeNavigation("file:///etc/passwd", backend), false);
  assert.equal(allowSubframeNavigation("javascript:alert(1)", backend), false);
  assert.equal(allowSubframeNavigation("http://user:pass@127.0.0.1:19327/preview/html-sandbox", backend), false);
});
