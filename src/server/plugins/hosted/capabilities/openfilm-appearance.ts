import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// OpenFilm 0.3.2 has no embed preference API. Its UI reads these two keys and reacts to
// storage notifications. Override just those reads in the embedded document, without
// writing any browser preferences or changing the upstream bundle.
const script = String.raw`(() => {
  if (window === window.parent) return;
  // OpenFilm's keyed redirect intentionally strips referrers. The plugin adds its own
  // exact origin to the embedded destination; 'open in new tab' uses the unmodified URL.
  const origin = new URLSearchParams(location.search).get('piAppearanceParent');
  if (!origin) return;
  let storage;
  try { storage = window.localStorage; } catch { return; }
  const language = 'openfilm.language', theme = 'openfilm.theme';
  const values = new Map();
  const getItem = Storage.prototype.getItem;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window.parent || event.origin !== origin || data?.type !== 'pi:video:appearance' || data.version !== 1
      || !['en', 'zh-CN'].includes(data.locale) || !['light', 'dark'].includes(data.theme)) return;
    if (!values.size) Storage.prototype.getItem = function (key) {
      return this === storage && values.has(key) ? values.get(key) : getItem.call(this, key);
    };
    const changed = [language, theme].filter((key, i) => values.get(key) !== [data.locale, data.theme][i]);
    values.set(language, data.locale);
    values.set(theme, data.theme);
    for (const key of changed) window.dispatchEvent(new StorageEvent('storage', { key, newValue: values.get(key), storageArea: storage }));
  });
})();
`;
const filename = `pi-video-appearance-${createHash("sha256").update(script).digest("hex").slice(0, 16)}.js`;
export const OPENFILM_APPEARANCE_ASSET = filename;

/** Run only inside a fresh, integrity-checked, host-owned toolchain installation. */
export async function installOpenFilmAppearance(modules: string): Promise<void> {
  const ui = join(modules, "openfilm", "studio", "ui", "dist");
  const entry = join(ui, "index.html");
  const html = await readFile(entry, "utf8");
  if (!html.includes("</head>")) throw new Error("OpenFilm Studio's verified HTML entry is missing its head");
  await writeFile(join(ui, "assets", filename), script);
  await writeFile(entry, html.replace("</head>", `  <script src="/assets/${filename}"></script>\n</head>`));
}
