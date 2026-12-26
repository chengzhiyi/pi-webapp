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

/** Parse a plain `http://127.0.0.1:<port>` origin (port > 0, no credentials).
 * When `requireBare` is true, reject paths, trailing slashes, queries, or fragments.
 * @param {unknown} value
 * @param {boolean} requireBare
 * @returns {string | null}
 */
function parseLoopbackOrigin(value, requireBare) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
    const port = Number(url.port);
    if (!url.port || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (url.username || url.password) return null;
    if (requireBare && (value !== url.origin || url.pathname !== "/" || url.search || url.hash)) return null;
    return url.origin;
  } catch { return null; }
}

/** Extracts bare `http://127.0.0.1:<port>` origins from actively mounted child frames
 * of `contents.mainFrame`, excluding `backendUrl` itself and non-loopback frames.
 * @param {any} contents
 * @param {string | undefined} backendUrl
 * @returns {string[]}
 */
export function mountedLoopbackFrameOrigins(contents, backendUrl) {
  try {
    if (!contents || contents.isDestroyed?.()) return [];
    /** @type {string | null} */
    let backendOrigin = null;
    if (backendUrl) {
      try { backendOrigin = new URL(backendUrl).origin; } catch { return []; }
    }
    const frames = contents.mainFrame?.frames;
    if (!Array.isArray(frames)) return [];
    /** @type {Set<string>} */
    const origins = new Set();
    for (const frame of frames) {
      try {
        const origin = parseLoopbackOrigin(frame?.url, false);
        if (origin && origin !== backendOrigin) origins.add(origin);
      } catch { /* Ignore disposed or inaccessible frames. */ }
    }
    return [...origins];
  } catch { return []; }
}

/** Only local export blobs from the app's current trusted document or actively
 * mounted loopback plugin stage frames may download.
 * The native save dialog remains the user's destination/overwrite consent boundary.
 * This adds no renderer IPC, filesystem API, remote download or navigation permission.
 * @param {any} event
 * @param {any} item
 * @param {any} contents
 * @param {{ expectedContents: any, backendUrl?: string, downloadsPath: string, allowedFrameOrigins?: Iterable<string> }} options
 */
export function configureLocalExport(event, item, contents, { expectedContents, backendUrl, downloadsPath, allowedFrameOrigins = [] }) {
  const deny = () => { event.preventDefault(); return false; };
  try {
    if (!backendUrl || !expectedContents || contents !== expectedContents || contents.isDestroyed() || !sameDocument(contents.getURL(), backendUrl)) return deny();
    const url = item.getURL(), chain = item.getURLChain();
    if (!url.startsWith("blob:") || !chain.length || chain.some(value => value !== url)) return deny();
    const blob = new URL(url.slice(5)), backend = new URL(backendUrl);
    /** @type {Set<string>} */
    const allowedOrigins = new Set();
    if (allowedFrameOrigins && typeof allowedFrameOrigins !== "string" && typeof allowedFrameOrigins[Symbol.iterator] === "function") {
      for (const candidate of allowedFrameOrigins) {
        const origin = parseLoopbackOrigin(candidate, true);
        if (origin) allowedOrigins.add(origin);
      }
    }
    if ((blob.origin !== backend.origin && !allowedOrigins.has(blob.origin)) || blob.username || blob.password || blob.search || blob.hash || !/^\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(blob.pathname)) return deny();
    const name = item.getFilename(), match = /\.([a-z0-9]+)$/i.exec(name);
    if (!name || name.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(name) || !match) return deny();
    const extension = match[1].toLowerCase();
    const mime = (item.getMimeType().split(";")[0] ?? "").trim().toLowerCase();
    if (!ALLOWED_EXPORT_MIMES[extension]?.includes(mime)) return deny();
    item.setSaveDialogOptions({ title: t("导出文件", "Export File"), defaultPath: join(downloadsPath, name), filters: [{ name: "Export", extensions: [extension] }], properties: ["showOverwriteConfirmation", "createDirectory"] });
    return true;
  } catch { return deny(); }
}
