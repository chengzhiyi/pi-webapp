import assert from "node:assert/strict";
import test from "node:test";
import {
  displayUserMessage,
  inspectEmbeddedSelectionReferences,
  withSelectionReferences,
  withWorkspaceContext,
} from "../../src/contracts/user-message.ts";
import type { SelectionReference } from "../../src/contracts/selection-reference.ts";

test("hides only pi-web's stored attachment paths while retaining filenames", () => {
  const root = `/tmp/pi-web/attachments/${"a".repeat(64)}`;
  const input = `图片内容\n\n附件 "图像.png"：${root}/图像.png\n\n附件 "report.xlsx"：${root}/report.xlsx`;
  assert.deepEqual(displayUserMessage(input), { text: "图片内容", attachments: [
    { name: "图像.png", image: true }, { name: "report.xlsx", image: false },
  ] });
  assert.deepEqual(displayUserMessage("请阅读\n\n附件 \"x\"：/tmp/other/x"), { text: "请阅读\n\n附件 \"x\"：/tmp/other/x", attachments: [] });
});

test("hides the floating composer's workspace tab reference and keeps it for display", () => {
  const root = `/tmp/pi-web/attachments/${"b".repeat(64)}`;
  const context = { title: "Excalidraw", kind: "plugin", contentId: "drawing-1", plugin: "excalidraw" };
  const sent = withWorkspaceContext("Tidy this layout", context);
  assert.deepEqual(displayUserMessage(sent), { text: "Tidy this layout", attachments: [], context });
  assert.deepEqual(displayUserMessage(`${sent}\n\n附件 "a.png"：${root}/a.png`), { text: "Tidy this layout", attachments: [{ name: "a.png", image: true }], context });
  assert.equal(withWorkspaceContext("Plain", null), "Plain");
  // A malformed or mid-text marker is ordinary user text.
  const typed = "[pi-web workspace tab in view] {broken";
  assert.deepEqual(displayUserMessage(`Note\n\n${typed}`), { text: `Note\n\n${typed}`, attachments: [] });
  assert.deepEqual(displayUserMessage(`${sent}\n\nmore`).text, `${sent}\n\nmore`);
});

test("shows a skill invocation and arguments instead of the stored instructions", () => {
  const token = "/skill:find-skills";
  const expanded = '<skill name="find-skills" location="/tmp/find-skills/SKILL.md">\nReferences are relative to /tmp/find-skills.\n\nInternal instructions\n</skill>';
  const args = "Find a tool\nfor editing audio";
  const context = { title: "File", kind: "file", contentId: "file-1" };
  const file = `/tmp/pi-web/attachments/${"b".repeat(64)}/report.md`;
  assert.deepEqual(displayUserMessage(expanded), { text: token, attachments: [], skill: { token, args: "" } });
  assert.deepEqual(displayUserMessage(`${withWorkspaceContext(`${expanded}\n\n${args}`, context)}\n\n附件 "report.md"：${file}`), {
    text: `${token} ${args}`, attachments: [{ name: "report.md", image: false }], context, skill: { token, args },
  });
  for (const text of [`Example:\n${expanded}`, expanded.replace("</skill>", ""), '<skill name="example" location="file">\nOrdinary markup\n</skill>']) {
    assert.deepEqual(displayUserMessage(text), { text, attachments: [] });
  }
});

test("round-trips structured selection references alongside legacy tab context, skills, and attachments", () => {
  const root = `/tmp/pi-web/attachments/${"c".repeat(64)}`;
  const videoRef: SelectionReference = {
    schemaVersion: 1,
    id: "ref_video-1",
    pluginId: "@example/video-fixture",
    pluginName: "Video Range Fixture",
    sessionId: "session-1",
    panelKind: "hosted:@example/video-fixture:workspace",
    contentId: "workspace",
    workspacePath: "media/clip.json",
    resourceLabel: "clip.json",
    resourceVersion: "v1",
    resourceDigest: "sha256:" + "a".repeat(64),
    selectionId: "range-b",
    locator: { startSec: 12.4, endSec: 18.0, track: "main" },
    summary: "00:12.4–00:18.0 · Walk cycle",
    preserve: ["camera framing", "audio track"],
    editScope: "Adjust arm swing only",
    advisoryOnly: true,
    hostSeal: "b".repeat(64),
  };
  const docRef: SelectionReference = {
    schemaVersion: 1,
    id: "ref_doc-1",
    pluginId: "@example/doc-fixture",
    pluginName: "Document Fixture",
    sessionId: "session-1",
    panelKind: "hosted:@example/doc-fixture:workspace",
    contentId: "workspace",
    workspacePath: "docs/chapter.md",
    resourceLabel: "chapter.md",
    resourceVersion: "rev-2",
    resourceDigest: "sha256:" + "d".repeat(64),
    selectionId: "para-2",
    locator: { paragraphId: "p2", charStart: 0, charEnd: 48 },
    summary: "Paragraph 2 · Opening hook",
    preserve: ["terminology"],
    advisoryOnly: true,
    hostSeal: "e".repeat(64),
  };
  const legacyContext = { title: "Files", kind: "files", contentId: "workspace", detail: "notes.txt · L2–4", reference: "Open file: notes.txt" };
  const combined = `${withSelectionReferences(withWorkspaceContext("Refine these two parts", legacyContext), [videoRef, docRef])}\n\n附件 "ref.png"：${root}/ref.png`;
  const displayed = displayUserMessage(combined);
  assert.equal(displayed.text, "Refine these two parts");
  assert.deepEqual(displayed.context, legacyContext);
  assert.deepEqual(displayed.selectionRefs, [videoRef, docRef]);
  assert.deepEqual(displayed.attachments, [{ name: "ref.png", image: true }]);

  // Empty selection list leaves prompt text unchanged.
  assert.equal(withSelectionReferences("Plain text", []), "Plain text");
  assert.equal(withSelectionReferences("Plain text", null), "Plain text");

  // Malformed or mid-text selection reference markers stay ordinary text in displayUserMessage
  // while inspectEmbeddedSelectionReferences flags them as suspicious for server-side rejection.
  const malformed = "Note\n\n[pi-web selection refs] {broken";
  assert.deepEqual(displayUserMessage(malformed), { text: malformed, attachments: [] });
  assert.equal(inspectEmbeddedSelectionReferences(malformed).hasMarker, true);
  assert.equal(inspectEmbeddedSelectionReferences(malformed).refs, null);
});
