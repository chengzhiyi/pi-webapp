import test from "node:test";
import assert from "node:assert/strict";
import { drawingDownload, fileDownload } from "../../src/client/plugins/hosted/runtime/download.ts";

test("drawing relay accepts only bounded local drawing blobs and safe filenames", () => {
  for (const [name, type] of [["中文.png", "image/png"], ["diagram.svg", "image/svg+xml"], ["screen@2x.jpg", "image/jpeg"], ["screen.webp", "image/webp"], ["draft.excalidraw", "application/json"]]) {
    const blob = new Blob(["fixture"], { type });
    assert.deepEqual(drawingDownload({ name, blob }), { name, blob });
  }
  for (const input of [
    {name:"../drawing.png",blob:new Blob(["x"],{type:"image/png"})},
    {name:"drawing.exe",blob:new Blob(["x"],{type:"image/png"})},
    {name:"drawing.png",blob:new Blob(["x"],{type:"text/html"})},
    {name:"drawing.jpg",blob:new Blob(["x"],{type:"image/png"})},
    {name:"drawing.svg",blob:new Blob([],{type:"image/svg+xml"})},
    {name:"drawing.png",url:"https://example.com/image.png"},
    {name:"drawing.png",blob:new Blob([new Uint8Array(16*1024*1024+1)],{type:"image/png"})},
    {name:"drawing\n.png",blob:new Blob(["x"],{type:"image/png"})},
  ]) assert.throws(()=>drawingDownload(input));
});

test("fileDownload supports policy-permitted xlsx, pisheet, and parameterized text/csv MIME types", () => {
  const sheetsPolicy = { extensions: ["xlsx", "csv", "pisheet", "json"] };
  for (const [name, type] of [
    ["budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["ledger.csv", "text/csv"],
    ["ledger.csv", "text/csv;charset=utf-8"],
    ["snapshot.pisheet", "application/json"],
    ["snapshot.pisheet", "application/json;charset=utf-8"],
  ]) {
    const blob = new Blob(["fixture"], { type });
    assert.deepEqual(fileDownload({ name, blob }, sheetsPolicy), { name, blob });
  }

  // Least privilege: xlsx remains rejected under default policy without explicit extension grant
  assert.throws(() =>
    fileDownload({
      name: "budget.xlsx",
      blob: new Blob(["x"], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
    }),
  );
  // Strict MIME base validation still blocks spoofed/executable payloads
  assert.throws(() =>
    fileDownload({ name: "budget.xlsx", blob: new Blob(["x"], { type: "text/html;charset=utf-8" }) }, sheetsPolicy),
  );
});

test("fileDownload supports policy-permitted 3D Stage mp4, webm, glb, and pi3d exports", () => {
  const stage3dPolicy = { extensions: ["png", "mp4", "webm", "glb", "pi3d", "json"], maxBytes: 64 * 1024 * 1024 };
  for (const [name, type] of [
    ["stage-3d.mp4", "video/mp4"],
    ["stage-3d.webm", "video/webm"],
    ["stage-3d.webm", "video/webm;codecs=vp9"],
    ["scene.glb", "model/gltf-binary"],
    ["scene.pi3d", "application/json"],
    ["scene.pi3d", "application/json;charset=utf-8"],
  ]) {
    const blob = new Blob(["fixture"], { type });
    assert.deepEqual(fileDownload({ name, blob }, stage3dPolicy), { name, blob });
  }

  // Least privilege: mp4/glb remain rejected under default policy without explicit extension grant
  assert.throws(() => fileDownload({ name: "stage-3d.mp4", blob: new Blob(["x"], { type: "video/mp4" }) }));
  assert.throws(() => fileDownload({ name: "scene.glb", blob: new Blob(["x"], { type: "model/gltf-binary" }) }));
  // Spoofed MIME still rejected
  assert.throws(() => fileDownload({ name: "scene.glb", blob: new Blob(["x"], { type: "text/javascript" }) }, stage3dPolicy));
});

test("fileDownload supports policy-permitted pidoc, html, canvas, subtitle, audio, and zip exports while preserving least privilege", () => {
  const mediaPolicy = { extensions: ["pidoc", "html", "canvas", "wav", "mp3", "ogg", "m4a", "vtt", "srt", "ass", "zip"], maxBytes: 64 * 1024 * 1024 };
  for (const [name, type] of [
    ["script.pidoc", "application/json"],
    ["script.pidoc", "application/json;charset=utf-8"],
    ["doc.html", "text/html"],
    ["doc.html", "text/html;charset=utf-8"],
    ["board.canvas", "application/json"],
    ["narration.wav", "audio/wav"],
    ["bgm.mp3", "audio/mpeg"],
    ["sfx.ogg", "audio/ogg"],
    ["voice.m4a", "audio/mp4"],
    ["voice2.m4a", "audio/x-m4a"],
    ["captions.vtt", "text/vtt"],
    ["captions.srt", "application/x-subrip"],
    ["captions-plain.srt", "text/plain"],
    ["styled.ass", "text/x-ssa"],
    ["bundle.zip", "application/zip"],
  ]) {
    const blob = new Blob(["fixture"], { type });
    assert.deepEqual(fileDownload({ name, blob }, mediaPolicy), { name, blob }, `${name} (${type})`);
  }
  // Least privilege: denied under default policy without explicit extension grant
  assert.throws(() => fileDownload({ name: "script.pidoc", blob: new Blob(["{}"], { type: "application/json" }) }));
  assert.throws(() => fileDownload({ name: "page.html", blob: new Blob(["<html></html>"], { type: "text/html" }) }));
  assert.throws(() => fileDownload({ name: "board.canvas", blob: new Blob(["{}"], { type: "application/json" }) }));
  assert.throws(() => fileDownload({ name: "narration.wav", blob: new Blob(["x"], { type: "audio/wav" }) }));
  assert.throws(() => fileDownload({ name: "bgm.mp3", blob: new Blob(["x"], { type: "audio/mpeg" }) }));
  assert.throws(() => fileDownload({ name: "bundle.zip", blob: new Blob(["x"], { type: "application/zip" }) }));
  // Executable scripts remain disallowed even if listed in policy extensions
  assert.throws(() => fileDownload({ name: "evil.js", blob: new Blob(["alert(1)"], { type: "text/javascript" }) }, { extensions: ["js"] }));
});
