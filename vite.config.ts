import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { sentryVitePlugin } from "@sentry/vite-plugin";
// @ts-ignore Build-only JavaScript helper; not included in either runtime bundle.
import { buildInfo, sentryBuildOptions, prepareSourceMaps } from "./scripts/build/build-config.mjs";
// @ts-ignore Build-only asset inventory generator.

const src = fileURLToPath(new URL("./web/src/", import.meta.url));
const output = process.env.PI_WEB_OUT_DIR
  ? resolve(process.env.PI_WEB_OUT_DIR)
  : fileURLToPath(new URL("./web/dist", import.meta.url));

export default defineConfig(async () => {
  const info = await buildInfo();
  return {
    root: src,
    base: "/",
    esbuild: { jsx: "automatic" },
    define: { __PI_WEB_RELEASE__: JSON.stringify(info.release), __PI_WEB_BUILD_ID__: JSON.stringify(info.buildId) },
    plugins: [
      sentryVitePlugin(sentryBuildOptions("browser", info, output)),
      { name: "pi-web-sentry-final-maps", writeBundle: { order: "pre", sequential: true, handler: () => prepareSourceMaps(output, true) } },
    ],
    build: {
      outDir: output,
      emptyOutDir: true,
      cssCodeSplit: true,
      manifest: true,
      sourcemap: "hidden",
      rollupOptions: {
        input: {
          app: fileURLToPath(new URL("./web/src/index.html", import.meta.url)),
          "mermaid-renderer": fileURLToPath(new URL("./web/src/preview/mermaid-renderer.ts", import.meta.url)),
        },
        output: {
          entryFileNames: (chunkInfo) => chunkInfo.name === "app" ? "assets/app.js" : `assets/${chunkInfo.name}.js`,
          chunkFileNames: "assets/[name]-[hash].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
  };
});
