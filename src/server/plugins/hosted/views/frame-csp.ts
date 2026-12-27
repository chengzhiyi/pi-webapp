import { HOSTED_CAPABILITIES } from "@chengzhiyi/pi-web-protocol";
import { VOICE_BROKER_CAPABILITY } from "#contracts/voice-companion.ts";

/** Exact reviewed upstream realtime voice endpoints granted ONLY when `voice.broker` is declared. */
export const VOICE_REALTIME_CONNECT_ORIGINS = [
  "wss://generativelanguage.googleapis.com",
  "https://api.openai.com",
] as const;

/** CSP for hosted plugin documents, workers and subresources. The parent page CSP is separate and unchanged. */
export const HOSTED_FRAME_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";
/** Strict inert CSP for plugin-owned static SVG artwork/icons so direct navigation can never run script. */
export const HOSTED_SVG_ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/** Capability string a package must declare (with manifest `browser.wasm: true`) to ask for WebAssembly compilation. */
export const BROWSER_WASM_CAPABILITY = HOSTED_CAPABILITIES.wasm;
/** Optional capability string for same-origin/blob/data audio & video playback (`media-src 'self' data: blob:`). */
export const BROWSER_MEDIA_CAPABILITY = HOSTED_CAPABILITIES.media;
/**
 * Adds only `'wasm-unsafe-eval'` (never `'unsafe-eval'`): WebAssembly compilation, not JS eval.
 * Granted when the reviewed host policy AND the package manifest both ask for it.
 * Optional `media: true` adds `media-src 'self' data: blob:` for same-origin/blob/data audio & video playback.
 */
export function hostedFrameCsp(options: { wasm?: boolean; media?: boolean; frames?: readonly string[]; voiceRealtime?: boolean } = {}): string {
  let csp = options.wasm ? HOSTED_FRAME_CSP.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") : HOSTED_FRAME_CSP;
  if (options.media) csp = csp.replace("img-src 'self' data: blob:", "img-src 'self' data: blob:; media-src 'self' data: blob:");
  if (options.voiceRealtime) csp = csp.replace("connect-src 'self'", `connect-src 'self' ${VOICE_REALTIME_CONNECT_ORIGINS.join(" ")}`);
  // Exact loopback origins of services the host itself runs for this plugin (never a wildcard, never a remote host).
  const frames = (options.frames ?? []).filter(origin => /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin));
  if (frames.length) csp = csp.replace("object-src 'none'", `frame-src ${frames.join(" ")}; object-src 'none'`);
  return csp;
}
export function manifestRequestsVoiceBroker(manifest: unknown): boolean {
  const m = manifest as { capabilities?: unknown } | null;
  return !!m && Array.isArray(m.capabilities) && m.capabilities.includes(VOICE_BROKER_CAPABILITY);
}
/** Capability string a package must declare (with manifest `browser.frames: [service]`) to embed a host-run service. */
export const BROWSER_FRAMES_CAPABILITY = HOSTED_CAPABILITIES.frames;
export function manifestRequestsFrames(manifest: unknown, service: string): boolean {
  const m = manifest as { browser?: { frames?: unknown }; capabilities?: unknown } | null;
  return !!m && Array.isArray(m.browser?.frames) && m.browser.frames.includes(service) && Array.isArray(m.capabilities) && m.capabilities.includes(BROWSER_FRAMES_CAPABILITY);
}
export function manifestRequestsWasm(manifest: unknown): boolean {
  const m = manifest as { browser?: { wasm?: unknown }; capabilities?: unknown } | null;
  return !!m && m.browser?.wasm === true && Array.isArray(m.capabilities) && m.capabilities.includes(BROWSER_WASM_CAPABILITY);
}
