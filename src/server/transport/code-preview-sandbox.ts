/**
 * Unprivileged sandbox documents for Markdown code-block previews (HTML and Mermaid).
 * Each route serves its own strict isolated CSP with `sandbox allow-scripts` (opaque null
 * origin, no `allow-same-origin`, no network via `connect-src 'none'`), leaving the parent
 * application's CSP completely unchanged.
 */

export const HTML_SANDBOX_PATH = "/preview/html-sandbox";
export const MERMAID_RENDERER_PATH = "/preview/mermaid-renderer";

/** Isolated CSP for user-authored HTML code previews: opaque origin, inline CSS/JS only, zero network. */
export const HTML_SANDBOX_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

/** Isolated CSP for the shared off-screen Mermaid renderer frame. */
export function mermaidRendererCsp(browserOrigin: string): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${browserOrigin}`,
    "style-src 'unsafe-inline'",
    `font-src ${browserOrigin} data:`,
    "img-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Escape closing script tags before embedding inside an inline `<script>` block. */
function escapeInlineScript(value: string): string {
  return value.replace(/<\/script/gi, "<\\/script");
}

/**
 * Wrap user-authored HTML (full document or fragment) with the sandbox bootstrap that
 * reports rendered height, blocks external navigation, and surfaces runtime errors.
 */
export function buildHtmlSandboxDocument(html: string, channel: string, dark: boolean): string {
  const channelLiteral = escapeInlineScript(JSON.stringify(channel));
  const helperScript = `<script>(function(ch){var last=0;function measure(){var d=document.documentElement,b=document.body;if(!d||!b)return;var h=Math.ceil(Math.max(b.scrollHeight,d.scrollHeight,b.offsetHeight));if(h>0&&h!==last){last=h;window.parent.postMessage({type:"pi-html-sandbox:resize",channel:ch,height:h},"*");}}window.addEventListener("error",function(e){window.parent.postMessage({type:"pi-html-sandbox:error",channel:ch,message:String(e&&e.message||"Script error")},"*");});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;window.parent.postMessage({type:"pi-html-sandbox:error",channel:ch,message:String(r&&r.message||r||"Unhandled rejection")},"*");});document.addEventListener("click",function(e){var t=e.target;var el=t&&t.closest?t.closest("a[href]"):null;if(!el)return;var href=el.getAttribute("href")||"";if(href.startsWith("#"))return;e.preventDefault();e.stopPropagation();},true);function start(){measure();if(typeof ResizeObserver==="function"&&document.body){new ResizeObserver(measure).observe(document.body);}if(typeof MutationObserver==="function"&&document.documentElement){new MutationObserver(measure).observe(document.documentElement,{childList:true,subtree:true,attributes:true});}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",start,{once:true});}else{start();}window.addEventListener("load",measure);})(${channelLiteral});</script>`;
  const trimmed = html.trim();
  const isFullDocument = /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(trimmed);
  if (!isFullDocument) {
    const scheme = dark ? "dark" : "light";
    const fg = dark ? "#e6edf3" : "#1f2328";
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:${scheme};}*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:12px;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:${fg};background:transparent;line-height:1.5;}</style>${helperScript}</head><body>${html}</body></html>`;
  }
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${helperScript}`);
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${helperScript}</head>`);
  }
  return `${helperScript}${html}`;
}

/**
 * Bootstrap HTML served at `/preview/html-sandbox`. Accepts a single `render` postMessage
 * from `window.parent` and writes the wrapped document via `document.open/write/close` so
 * user `<script>` elements execute normally while retaining the HTTP sandbox & CSP headers.
 */
export const HTML_SANDBOX_DOCUMENT = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
<script>
(function(){
  var rendered = false;
  function escapeScript(v) { return v.replace(/<\\/script/gi, "<\\\\/script"); }
  function buildDoc(html, ch, dark) {
    var chLit = escapeScript(JSON.stringify(ch));
    var helper = '<script>(function(ch){var last=0;function measure(){var d=document.documentElement,b=document.body;if(!d||!b)return;var h=Math.ceil(Math.max(b.scrollHeight,d.scrollHeight,b.offsetHeight));if(h>0&&h!==last){last=h;window.parent.postMessage({type:"pi-html-sandbox:resize",channel:ch,height:h},"*");}}window.addEventListener("error",function(e){window.parent.postMessage({type:"pi-html-sandbox:error",channel:ch,message:String(e&&e.message||"Script error")},"*");});window.addEventListener("unhandledrejection",function(e){var r=e&&e.reason;window.parent.postMessage({type:"pi-html-sandbox:error",channel:ch,message:String(r&&r.message||r||"Unhandled rejection")},"*");});document.addEventListener("click",function(e){var t=e.target;var el=t&&t.closest?t.closest("a[href]"):null;if(!el)return;var href=el.getAttribute("href")||"";if(href.startsWith("#"))return;e.preventDefault();e.stopPropagation();},true);function start(){measure();if(typeof ResizeObserver==="function"&&document.body){new ResizeObserver(measure).observe(document.body);}if(typeof MutationObserver==="function"&&document.documentElement){new MutationObserver(measure).observe(document.documentElement,{childList:true,subtree:true,attributes:true});}}if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",start,{once:true});}else{start();}window.addEventListener("load",measure);})(' + chLit + ');<\\/script>';
    var trimmed = html.trim();
    var isFull = /^\\s*(?:<!doctype\\s+html|<html[\\s>])/i.test(trimmed);
    if (!isFull) {
      var scheme = dark ? "dark" : "light";
      var fg = dark ? "#e6edf3" : "#1f2328";
      return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:' + scheme + ';}*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:12px;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:' + fg + ';background:transparent;line-height:1.5;}</style>' + helper + '</head><body>' + html + '</body></html>';
    }
    if (/<head[\\s>]/i.test(html)) return html.replace(/<head([^>]*)>/i, '<head$1>' + helper);
    if (/<html[\\s>]/i.test(html)) return html.replace(/<html([^>]*)>/i, '<html$1><head>' + helper + '</head>');
    return helper + html;
  }
  window.addEventListener("message", function(event) {
    if (rendered || event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== "pi-html-sandbox:render") return;
    if (typeof data.channel !== "string" || typeof data.html !== "string") return;
    rendered = true;
    var doc = buildDoc(data.html, data.channel, Boolean(data.dark));
    document.open();
    document.write(doc);
    document.close();
  });
  window.parent.postMessage({ type: "pi-html-sandbox:ready" }, "*");
})();
</script>
</body>
</html>`;

/** Minimal shell served at `/preview/mermaid-renderer` that loads the Vite-built Mermaid bundle. */
export const MERMAID_RENDERER_DOCUMENT = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>html,body,#stage{margin:0;padding:0;background:transparent;}</style>
</head>
<body>
  <div id="stage"></div>
  <script type="module" src="/assets/mermaid-renderer.js"></script>
</body>
</html>`;
