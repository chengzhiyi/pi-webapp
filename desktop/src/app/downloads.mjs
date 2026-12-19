import { join } from "node:path";
import { sameDocument } from "./backend.mjs";
import { localize as t } from "./locale.mjs";

/** Safe local export types allowed for blob downloads from the trusted document. */
const ALLOWED_EXPORT_MIMES = {
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  svg: ["image/svg+xml"],
  excalidraw: ["application/json"],
  pisheet: ["application/json"],
  pi3d: ["application/json"],
  pidoc: ["application/json"],
  canvas: ["application/json"],
  json: ["application/json"],
  csv: ["text/csv"],
  txt: ["text/plain"],
  md: ["text/markdown"],
  html: ["text/html"],
  pdf: ["application/pdf"],
  fig: ["application/octet-stream"],
  glb: ["model/gltf-binary"],
  mp4: ["video/mp4"],
  webm: ["video/webm"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  wav: ["audio/wav"],
  mp3: ["audio/mpeg"],
  ogg: ["audio/ogg"],
  m4a: ["audio/mp4", "audio/x-m4a"],
  vtt: ["text/vtt"],
  srt: ["application/x-subrip", "text/plain"],
  ass: ["text/plain", "text/x-ssa"],
  zip: ["application/zip"],
};

/** Only local export blobs from the app's current trusted document may download.
 * The native save dialog remains the user's destination/overwrite consent boundary.
 * This adds no renderer IPC, filesystem API, remote download or navigation permission.
 */
export function configureLocalExport(event, item, contents, { expectedContents, backendUrl, downloadsPath }) {
  const deny = () => { event.preventDefault(); return false; };
  try {
    if (!backendUrl || !expectedContents || contents !== expectedContents || contents.isDestroyed() || !sameDocument(contents.getURL(), backendUrl)) return deny();
    const url = item.getURL(), chain = item.getURLChain();
    if (!url.startsWith("blob:") || !chain.length || chain.some(value => value !== url)) return deny();
    const blob = new URL(url.slice(5)), backend = new URL(backendUrl);
    if (blob.origin !== backend.origin || blob.username || blob.password || blob.search || blob.hash || !/^\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(blob.pathname)) return deny();
    const name = item.getFilename(), match = /\.([a-z0-9]+)$/i.exec(name);
    if (!name || name.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(name) || !match) return deny();
    const extension = match[1].toLowerCase();
    const mime = (item.getMimeType().split(";")[0] ?? "").trim().toLowerCase();
    if (!ALLOWED_EXPORT_MIMES[extension]?.includes(mime)) return deny();
    item.setSaveDialogOptions({ title: t("导出文件", "Export File"), defaultPath: join(downloadsPath, name), filters: [{ name: "Export", extensions: [extension] }], properties: ["showOverwriteConfirmation", "createDirectory"] });
    return true;
  } catch { return deny(); }
}
