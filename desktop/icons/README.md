# Pi Webapp icon

Original artwork for this project, covered by the repository's MIT license.

- **π**: custom-drawn unbroken architectural `π` monogram (`U2 Monolith Ink`, no fonts or third-party assets).
- **Holographic orbital hub**: cobalt-to-sky orbital ring (`#3451D1` → `#0EA5E9`) representing the local Agent core orchestrating interactive plugins.
- Luminous porcelain Apple-squircle tile (`#FFFFFF` → `#F3F6FF` → `#E3EBFF`), deep obsidian ink (`#0F172A`), and subtle rim bevel.
- The 1024px canvas includes a 64px transparent margin; the tile uses a continuous-curvature superellipse (`n=4.6`) with no baked-in desktop background or drop shadow.

Edit `icon.svg`, then run `npm run desktop:icons`. This requires Playwright
Chromium, or `PI_WEB_TEST_CHROME=true` with an installed Google Chrome. The
cross-platform generator uses no image services or platform-specific converters.
Commit all three generated assets together:

- `icon.png`: 1024×1024 RGBA, used by Linux and Electron windows/development Dock.
- `icon.icns`: macOS standard and Retina sizes through 1024px.
- `icon.ico`: PNG entries at 16, 24, 32, 48, 64, 128 and 256px for Windows.

`npm run test:desktop` validates the containers, dimensions and packaging config.
Normal desktop builds consume these files without re-rendering them. For macOS
release validation, also check `CFBundleIconFile` and compare the bundled ICNS
with this source; the packaged smoke test verifies that the PNG loads via
Electron's native image decoder from inside the ASAR.
