/** Safe, non-executable MIME types allowed for host-relayed plugin file downloads. */
const SAFE_DOWNLOAD_MIMES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  excalidraw: "application/json",
  pisheet: "application/json",
  pi3d: "application/json",
  pidoc: "application/json",
  json: "application/json",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  pdf: "application/pdf",
  fig: "application/octet-stream",
  glb: "model/gltf-binary",
  mp4: "video/mp4",
  webm: "video/webm",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  wav: "audio/wav",
  mp3: "audio/mpeg",
};
const DEFAULT_EXTENSIONS = ["png", "jpg", "webp", "svg", "excalidraw", "json"] as const;

export interface DownloadPolicy {
  extensions?: readonly string[];
  maxBytes?: number;
}

/** Render-frame exports become top-document downloads. Firefox otherwise treats a
 * blob link in an iframe as a frame navigation blocked by the parent's CSP.
 * No remote URL, filesystem path, renderer IPC, or CSP relaxation is accepted.
 */
export function fileDownload(input: unknown, policy?: DownloadPolicy): { blob: Blob; name: string } {
  const value = input as { blob?: unknown; name?: unknown } | null;
  const maxBytes = Math.min(policy?.maxBytes ?? 16 * 1024 * 1024, 64 * 1024 * 1024);
  if (!value || !(value.blob instanceof Blob) || !value.blob.size || value.blob.size > maxBytes
    || typeof value.name !== "string" || value.name.length > 200 || /[/\\\x00-\x1f\x7f]/.test(value.name)) throw new Error("Invalid file download");
  const extension = value.name.split(".").pop()?.toLowerCase();
  const allowed = policy?.extensions?.length ? policy.extensions : DEFAULT_EXTENSIONS;
  const mime = extension && allowed.includes(extension) ? SAFE_DOWNLOAD_MIMES[extension] : undefined;
  const actualMime = value.blob.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime || actualMime !== mime) throw new Error("Unsupported file download");
  return { blob: value.blob, name: value.name };
}
export function downloadFile(input: unknown, policy?: DownloadPolicy) {
  const { blob, name } = fileDownload(input, policy);
  const url = URL.createObjectURL(blob), anchor = document.createElement("a");
  anchor.href = url; anchor.download = name; anchor.hidden = true;
  document.body.append(anchor);
  try { anchor.click(); } finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}
/** Legacy aliases retained for older tests and callers. */
export const drawingDownload = (input: unknown) => fileDownload(input);
export const downloadDrawing = (input: unknown) => downloadFile(input);
