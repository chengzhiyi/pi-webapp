import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const outputPath = resolve(root, "assets/cover-webapp.png");

const WIDTH = 1600;
const HEIGHT = 900;

async function toDataUri(relPath, mime) {
  const bytes = await readFile(resolve(root, relPath));
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

async function main() {
  const [logoSvg, stage3dUri, videoUri, openpencilUri, sheetsUri, excalidrawUri] = await Promise.all([
    readFile(resolve(root, "website/public/logo.svg"), "utf8"),
    toDataUri("website/public/images/stage-3d-desk.webp", "image/webp"),
    toDataUri("assets/readme/video.png", "image/png"),
    toDataUri("assets/readme/openpencil.png", "image/png"),
    toDataUri("assets/readme/sheets.png", "image/png"),
    toDataUri("assets/readme/excalidraw.png", "image/png"),
  ]);

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html, body {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    background: #080c17;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }

  .canvas {
    position: relative;
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    padding: 20px 24px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    background:
      radial-gradient(64% 58% at 18% 0%, rgba(52, 81, 209, 0.28), transparent 68%),
      radial-gradient(48% 52% at 88% 4%, rgba(14, 165, 233, 0.20), transparent 64%),
      radial-gradient(50% 45% at 50% 100%, rgba(99, 102, 241, 0.14), transparent 72%),
      linear-gradient(180deg, #0b1020 0%, #080c17 100%);
  }

  .dots {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image: radial-gradient(circle, rgba(148, 163, 184, 0.14) 1px, transparent 1px);
    background-size: 24px 24px;
    mask-image: radial-gradient(ellipse 88% 72% at 50% 30%, #000 18%, transparent 82%);
    -webkit-mask-image: radial-gradient(ellipse 88% 72% at 50% 30%, #000 18%, transparent 82%);
  }

  /* ---- Top Brand Header ---- */
  .header {
    position: relative;
    z-index: 2;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 2px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 13px;
  }

  .logo {
    width: 38px;
    height: 38px;
    flex-shrink: 0;
    filter: drop-shadow(0 6px 14px rgba(52, 81, 209, 0.35));
  }

  .logo svg {
    width: 100%;
    height: 100%;
    display: block;
  }

  .brand-name {
    font-size: 24px;
    font-weight: 760;
    letter-spacing: -0.03em;
    color: #f8fafc;
    line-height: 1;
  }

  .brand-sep {
    width: 1px;
    height: 20px;
    background: rgba(148, 163, 184, 0.28);
  }

  .tagline {
    font-size: 16px;
    font-weight: 500;
    letter-spacing: -0.01em;
    color: #cbd5e1;
  }

  .tagline strong {
    color: #f8fafc;
    font-weight: 600;
  }

  .badges {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 30px;
    padding: 0 12px;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(15, 23, 42, 0.72);
    color: #cbd5e1;
  }

  .badge-accent {
    border-color: rgba(138, 162, 255, 0.36);
    background: linear-gradient(135deg, rgba(52, 81, 209, 0.28), rgba(14, 165, 233, 0.18));
    color: #eef2ff;
  }

  .badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: #38bdf8;
    box-shadow: 0 0 8px rgba(56, 189, 248, 0.85);
  }

  /* ---- Bento Rows ---- */
  .row {
    position: relative;
    z-index: 2;
    display: grid;
    gap: 12px;
  }

  .row-hero {
    grid-template-columns: 790px 750px;
    height: 444px;
  }

  .row-studios {
    grid-template-columns: repeat(3, 1fr);
    height: 290px;
  }

  /* ---- Studio Card ---- */
  .card {
    display: flex;
    flex-direction: column;
    border-radius: 14px;
    overflow: hidden;
    background: #0e1424;
    border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow:
      0 20px 44px -22px rgba(0, 0, 0, 0.85),
      inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }

  .card-head {
    height: 36px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 13px;
    background: linear-gradient(180deg, rgba(20, 28, 48, 0.96), rgba(14, 20, 36, 0.98));
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  }

  .card-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
  }

  .card-title {
    font-size: 13.5px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #f8fafc;
  }

  .card-sub {
    font-size: 11.5px;
    font-weight: 500;
    color: #94a3b8;
    letter-spacing: 0.005em;
  }

  .card-meta {
    font-size: 11.5px;
    font-weight: 550;
    color: #cbd5e1;
    opacity: 0.88;
    white-space: nowrap;
  }

  .card-stage {
    position: relative;
    flex: 1;
    overflow: hidden;
    background: #0b0f1a;
  }

  .card-stage.light {
    background: #ffffff;
  }

  .card-stage img {
    position: absolute;
    display: block;
    image-rendering: -webkit-optimize-contrast;
  }

  /* Individual focal framing on real screenshots */
  /* 3D Stage (1800x1075 -> 790x408): trims left rail & outer host tab bar cleanly while keeping full toolbar (Scene 137 -> Export + 3D Gizmo), glowing brass lamp, MacBook Pro running pi-webapp, portal character, and full trackpad */
  .img-3d {
    width: 104.2%;
    height: auto;
    left: -4.0%;
    top: -22px;
  }

  /* Subtle vignette along bottom edge of 3D Stage for smooth dark-card grounding */
  .scrim-3d {
    position: absolute;
    inset: auto 0 0 0;
    height: 24px;
    background: linear-gradient(180deg, rgba(8, 12, 23, 0) 0%, rgba(8, 12, 23, 0.42) 100%);
    pointer-events: none;
  }

  /* Video · OpenFilm Studio (2160x1290 -> 750x408): trims left rail & outer chrome while keeping preview monitor, Properties, and all V2/V1/A1 tracks fully visible */
  .img-video {
    width: 104.0%;
    height: auto;
    left: -3.5%;
    top: -40px;
  }

  /* OpenPencil (2160x1290 -> 509x258): starts cleanly at the canvas seam so LUMINA 04 desktop + mobile artboards, floating toolbar, and right Agent/Undo/Save panel render large with zero cut-off sidebar text */
  .img-pencil {
    width: 126.8%;
    height: auto;
    left: -26.6%;
    top: -18px;
  }

  /* Sheets (2160x1290 -> 509x258): keeps full toolbar including '2 conflicts · Review' & '2 protected' pills, KPI header, columns A-L, and centered Conflict Review modal */
  .img-sheets {
    width: 104.0%;
    height: auto;
    left: -3.8%;
    top: -14px;
  }

  /* Excalidraw (2160x1290 -> 509x258): balances left/right canvas margins around all 4 architecture zones and the top native toolbar */
  .img-excalidraw {
    width: 107.6%;
    height: auto;
    left: -5.2%;
    top: -16px;
  }

  /* ---- Bottom Unified Strip ---- */
  .strip {
    position: relative;
    z-index: 2;
    height: 44px;
    border-radius: 11px;
    padding: 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    background: linear-gradient(180deg, rgba(19, 27, 46, 0.88), rgba(13, 19, 34, 0.94));
    border: 1px solid rgba(255, 255, 255, 0.10);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
  }

  .strip-group {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .strip-label {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #64748b;
  }

  .strip-docs-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 26px;
    padding: 0 10px;
    border-radius: 7px;
    background: rgba(96, 165, 250, 0.14);
    border: 1px solid rgba(96, 165, 250, 0.30);
    font-size: 12.5px;
    font-weight: 700;
    color: #eff6ff;
  }

  .strip-docs {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: #cbd5e1;
  }

  .strip-divider {
    width: 1px;
    height: 18px;
    background: rgba(148, 163, 184, 0.22);
  }

  .pill-list {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    height: 24px;
    padding: 0 9px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #e2e8f0;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .cmd {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 28px;
    padding: 0 11px;
    border-radius: 7px;
    font-family: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
    font-size: 12.5px;
    font-weight: 600;
    color: #7dd3fc;
    background: rgba(14, 165, 233, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.30);
  }

  .cmd-prompt {
    color: #38bdf8;
    opacity: 0.7;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="dots"></div>

    <header class="header">
      <div class="brand">
        <div class="logo">${logoSvg}</div>
        <span class="brand-name">pi-webapp</span>
        <span class="brand-sep"></span>
        <span class="tagline"><strong>You bring the craft.</strong> Your Agent does the work.</span>
      </div>
      <div class="badges">
        <span class="badge badge-accent"><span class="badge-dot"></span>6 Official Interactive Plugins</span>
        <span class="badge">Local-first · MIT · Web &amp; Desktop</span>
      </div>
    </header>

    <section class="row row-hero">
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="dot" style="background:#f97316;box-shadow:0 0 8px rgba(249,115,22,.65)"></span>
            <span class="card-title">3D Stage</span>
            <span class="card-sub">Three.js · GLB &amp; Motion</span>
          </div>
          <span class="card-meta">137 Objects · Locked Camera · MP4</span>
        </div>
        <div class="card-stage">
          <img class="img-3d" src="${stage3dUri}" alt="3D Stage" />
          <div class="scrim-3d"></div>
        </div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="dot" style="background:#fbbf24;box-shadow:0 0 8px rgba(251,191,36,.6)"></span>
            <span class="card-title">Video · OpenFilm Studio</span>
            <span class="card-sub">Multi-track Timeline</span>
          </div>
          <span class="card-meta">3D Clips · Locked Audio · 4K Render</span>
        </div>
        <div class="card-stage">
          <img class="img-video" src="${videoUri}" alt="Video OpenFilm Studio" />
        </div>
      </article>
    </section>

    <section class="row row-studios">
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="dot" style="background:#a78bfa;box-shadow:0 0 8px rgba(167,139,250,.6)"></span>
            <span class="card-title">OpenPencil</span>
          </div>
          <span class="card-meta">Real .fig UI &amp; Code</span>
        </div>
        <div class="card-stage">
          <img class="img-pencil" src="${openpencilUri}" alt="OpenPencil" />
        </div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="dot" style="background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.6)"></span>
            <span class="card-title">Sheets</span>
          </div>
          <span class="card-meta">Live Formulas &amp; Cell Locks</span>
        </div>
        <div class="card-stage light">
          <img class="img-sheets" src="${sheetsUri}" alt="Sheets" />
        </div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <span class="dot" style="background:#38bdf8;box-shadow:0 0 8px rgba(56,189,248,.6)"></span>
            <span class="card-title">Excalidraw</span>
          </div>
          <span class="card-meta">Editable Diagrams</span>
        </div>
        <div class="card-stage light">
          <img class="img-excalidraw" src="${excalidrawUri}" alt="Excalidraw" />
        </div>
      </article>
    </section>

    <footer class="strip">
      <div class="strip-group">
        <span class="strip-docs-pill"><span class="dot" style="background:#60a5fa;box-shadow:0 0 8px rgba(96,165,250,.65)"></span>+ Docs</span>
        <span class="strip-docs">Block Markdown · Red/Green AI Review</span>
        <span class="strip-divider"></span>
        <span class="strip-label">Built-in</span>
        <div class="pill-list">
          <span class="pill">Files</span>
          <span class="pill">Git Diff</span>
          <span class="pill">Terminal</span>
          <span class="pill">/tree</span>
          <span class="pill">Web Preview</span>
        </div>
      </div>
      <div class="cmd"><span class="cmd-prompt">$</span>npx pi-webapp</div>
    </footer>
  </div>
</body>
</html>`;

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
    });
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(async () => {
      await Promise.all(
        Array.from(document.images).map((img) =>
          img.complete ? img.decode().catch(() => {}) : new Promise((r) => { img.onload = r; img.onerror = r; }),
        ),
      );
    });
    await page.screenshot({ path: outputPath, type: "png" });
    console.log(`Generated ${outputPath} (${WIDTH}x${HEIGHT})`);
  } finally {
    await browser.close();
  }
}

async function launchBrowser() {
  if (process.env.PI_WEB_TEST_CHROME === "true") {
    return chromium.launch({ headless: true, channel: "chrome" });
  }
  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    if (err instanceof Error && err.message.includes("Executable doesn't exist")) {
      return chromium.launch({ headless: true, channel: "chrome" });
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
